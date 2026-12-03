import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  CreateWebhookKeyBody,
  ShopDomain,
  ShopifyInstallBody,
  type CreateWebhookKeyResponse,
  type IntegrationsResponse,
  type ShopifyInstallResponse,
} from '@revenue-os/shared';
import { sql } from 'kysely';
import { withContext, type Db } from '../../db/client.js';
import type { Env } from '../../env.js';
import { audit } from '../../lib/audit.js';

import { z } from 'zod';
import { AppError, parse } from '../../lib/errors.js';
import { verifyShopifyOAuthQuery } from '../ingestion/signatures.js';
import { safeShopifyError, WEBHOOK_TOPICS, type ShopifyClient } from './client.js';
import { saveWebhookResults, type StoredTopics } from './webhooks.js';
import { encrypt } from '../../lib/crypto.js';
import { shopAccessToken, ShopReauthError, tokenColumns } from './tokens.js';

const STATE_COOKIE = 'shopify_oauth';
const STATE_PATH = '/api/v1/integrations/shopify';
const STATE_TTL_SEC = 600;

const alnum = (n: number) => {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = randomBytes(n);
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
};

export interface IntegrationRouteOptions {
  db: Db;
  env: Env;
  shopify: ShopifyClient;
}

export async function integrationRoutes(
  app: FastifyInstance,
  { db, env, shopify }: IntegrationRouteOptions,
): Promise<void> {
  const configured = Boolean(env.SHOPIFY_API_KEY && env.SHOPIFY_API_SECRET);
  const meta = (req: FastifyRequest) => ({
    ip: req.ip ?? null,
    userAgent: req.headers['user-agent'] ?? null,
  });
  const ctx = (req: FastifyRequest) => ({ tenantId: req.auth!.tenantId, userId: req.auth!.userId });
  const manage = { preHandler: app.requireRole('owner', 'admin') };

  app.get(
    '/',
    { preHandler: app.requireRole('owner', 'admin', 'agent') },
    async (req): Promise<IntegrationsResponse> =>
      withContext(db, ctx(req), async (tx) => {
        const shops = await tx
          .selectFrom('shopify_shops')
          .select([
            'shop_domain',
            'installed_at',
            'uninstalled_at',
            'webhooks_registered',
            'webhook_topics',
            'needs_reauth',
          ])
          .orderBy('installed_at', 'desc')
          .execute();
        const keys = await tx
          .selectFrom('webhook_keys')
          .select(['id', 'label', 'created_at', 'revoked_at'])
          .orderBy('created_at', 'desc')
          .execute();
        return {
          shopify: shops.map((s) => ({
            shopDomain: s.shop_domain,
            installedAt: new Date(s.installed_at).toISOString(),
            uninstalledAt: s.uninstalled_at ? new Date(s.uninstalled_at).toISOString() : null,
            webhooksRegistered: s.webhooks_registered,
            needsReauth: s.needs_reauth,
            webhookTopics: WEBHOOK_TOPICS.map((topic) => {
              const t = (s.webhook_topics as StoredTopics)[topic];
              return { topic, ok: t?.ok ?? false, error: t?.error ?? null, at: t?.at ?? null };
            }),
          })),
          webhookKeys: keys.map((k) => ({
            keyId: k.id,
            label: k.label,
            createdAt: new Date(k.created_at).toISOString(),
            revokedAt: k.revoked_at ? new Date(k.revoked_at).toISOString() : null,
          })),
        };
      }),
  );

  /* ------------------------- Shopify OAuth install ------------------------ */

  app.post(
    '/shopify/install',
    { preHandler: [app.requireRole('owner', 'admin'), app.denyDemo] },
    async (req, reply): Promise<ShopifyInstallResponse> => {
      if (!configured) throw new AppError('SERVICE_UNAVAILABLE', 'Shopify app is not configured');
      const { shop } = parse(ShopifyInstallBody, req.body);
      const nonce = randomBytes(32).toString('base64url');
      await withContext(db, ctx(req), (tx) =>
        tx
          .insertInto('shopify_oauth_states')
          .values({
            nonce,
            tenant_id: req.auth!.tenantId!,
            user_id: req.auth!.userId,
            shop_domain: shop,
            expires_at: new Date(Date.now() + STATE_TTL_SEC * 1000),
          })
          .execute(),
      );
      // Lax (not Strict): the callback is a top-level redirect FROM Shopify.
      reply.setCookie(STATE_COOKIE, nonce, {
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        path: STATE_PATH,
        maxAge: STATE_TTL_SEC,
      });
      const url = new URL(`https://${shop}/admin/oauth/authorize`);
      url.searchParams.set('client_id', env.SHOPIFY_API_KEY);
      url.searchParams.set('scope', env.SHOPIFY_SCOPES);
      url.searchParams.set('redirect_uri', `${env.APP_URL}${STATE_PATH}/callback`);
      url.searchParams.set('state', nonce);
      return { authorizeUrl: url.toString() };
    },
  );

  app.get(
    '/shopify/callback',
    async (req: FastifyRequest<{ Querystring: Record<string, string> }>, reply: FastifyReply) => {
      const done = (q: string) => {
        reply.clearCookie(STATE_COOKIE, { path: STATE_PATH });
        return reply.redirect(`${env.APP_URL}/dashboard?shopify=${q}`, 302);
      };
      const fail = (reason: string) => {
        req.log.warn({ reason }, 'shopify oauth callback rejected');
        return done(`error&reason=${reason}`);
      };
      if (!configured) return fail('not_configured');

      const q = req.query;
      if (!verifyShopifyOAuthQuery(q, env.SHOPIFY_API_SECRET)) return fail('invalid_hmac');
      const shopParsed = ShopDomain.safeParse(q.shop);
      if (!shopParsed.success || !q.code || !q.state) return fail('invalid_request');
      const shop = shopParsed.data;
      if (req.cookies[STATE_COOKIE] !== q.state) return fail('invalid_state');

      const { rows } = await sql<{ tenant_id: string; user_id: string; shop_domain: string }>`
      SELECT * FROM shopify_consume_oauth_state(${q.state})`.execute(db);
      const state = rows[0];
      if (!state || state.shop_domain !== shop) return fail('invalid_state');

      let token: { accessToken: string; scope: string };
      try {
        token = await shopify.exchangeCode(shop, q.code);
      } catch (e) {
        req.log.error({ err: e }, 'shopify token exchange failed');
        return fail('exchange_failed');
      }
      const granted = new Set(token.scope.split(',').map((s) => s.trim()));
      // write_X implies read_X in Shopify's scope model.
      const missing = env.SHOPIFY_SCOPES.split(',')
        .map((s) => s.trim())
        .filter((s) => !granted.has(s) && !granted.has(s.replace(/^read_/, 'write_')));
      if (missing.length) return fail('insufficient_scopes');

      const cols = tokenColumns(token, env.ENCRYPTION_KEY, new Date());
      const ok = await withContext(
        db,
        { tenantId: state.tenant_id, userId: state.user_id },
        async (tx) => {
          try {
            await sql`
          INSERT INTO shopify_shops (tenant_id, shop_domain, access_token_enc, refresh_token_enc,
            access_token_expires_at, refresh_token_expires_at, needs_reauth, scopes, webhooks_registered)
          VALUES (${state.tenant_id}, ${shop}, ${cols.access_token_enc}, ${cols.refresh_token_enc},
            ${cols.access_token_expires_at}, ${cols.refresh_token_expires_at}, false, ${token.scope}, false)
          ON CONFLICT (shop_domain) DO UPDATE SET
            access_token_enc = EXCLUDED.access_token_enc, refresh_token_enc = EXCLUDED.refresh_token_enc,
            access_token_expires_at = EXCLUDED.access_token_expires_at,
            refresh_token_expires_at = EXCLUDED.refresh_token_expires_at, needs_reauth = false,
            scopes = EXCLUDED.scopes, uninstalled_at = NULL, installed_at = now(), updated_at = now()
          WHERE shopify_shops.tenant_id = EXCLUDED.tenant_id`.execute(tx);
          } catch {
            return false; // conflicting row belongs to another tenant (RLS) -> rejected
          }
          const mine = await tx
            .selectFrom('shopify_shops')
            .select('id')
            .where('shop_domain', '=', shop)
            .executeTakeFirst();
          if (!mine) return false;
          await audit(tx, {
            tenantId: state.tenant_id,
            actorUserId: state.user_id,
            action: 'shopify.installed',
            target: `shop:${shop}`,
            ...meta(req),
          });
          return true;
        },
      ).catch(() => false);
      if (!ok) return fail('shop_taken');

      const results = await shopify
        .registerWebhooks(
          shop,
          token.accessToken,
          `${env.WEBHOOK_BASE_URL}/webhooks/shopify`,
          WEBHOOK_TOPICS,
        )
        .catch((e: unknown) =>
          WEBHOOK_TOPICS.map((topic) => ({
            topic,
            ok: false,
            error: safeShopifyError(e instanceof Error ? e.message : String(e)),
          })),
        );
      await withContext(db, { tenantId: state.tenant_id, userId: state.user_id }, (tx) =>
        saveWebhookResults(tx, shop, results, new Date(), req.log),
      );
      return done('connected');
    },
  );

  /** "Retry webhook setup": re-registers every topic for one of the tenant's shops. */
  app.post(
    '/shopify/webhooks/retry',
    { preHandler: [app.requireRole('owner', 'admin'), app.denyDemo] },
    async (req) => {
      const { shop } = parse(z.object({ shop: z.string().max(255) }).strict(), req.body ?? {});
      let access: { shop: string; token: string } | null;
      try {
        access = await shopAccessToken(
          db,
          { env, shopify },
          { tenantId: req.auth!.tenantId!, shop },
        );
      } catch (e) {
        if (e instanceof ShopReauthError)
          throw new AppError('CONFLICT', 'Reconnect your Shopify store first, then retry.');
        throw e;
      }
      if (!access) throw new AppError('NOT_FOUND', 'No connected shop with this domain');
      // provider call outside any transaction
      const results = await shopify.registerWebhooks(
        shop,
        access.token,
        `${env.WEBHOOK_BASE_URL}/webhooks/shopify`,
        WEBHOOK_TOPICS,
      );
      const allOk = await withContext(db, ctx(req), async (tx) => {
        const ok = await saveWebhookResults(tx, shop, results, new Date(), req.log);
        await audit(tx, {
          tenantId: req.auth!.tenantId,
          actorUserId: req.auth!.userId,
          action: 'shopify.webhooks_retried',
          target: `shop:${shop}`,
          meta: { failed: results.filter((r) => !r.ok).map((r) => r.topic) },
          ...meta(req),
        });
        return ok;
      });
      return { ok: allOk, topics: results };
    },
  );

  /* --------------------------- Generic webhook keys ----------------------- */

  app.post('/webhook-keys', manage, async (req, reply): Promise<CreateWebhookKeyResponse> => {
    const { label } = parse(CreateWebhookKeyBody, req.body ?? {});
    const keyId = `whk_${alnum(24)}`;
    const secret = `whsec_${randomBytes(32).toString('base64url')}`;
    await withContext(db, ctx(req), async (tx) => {
      await tx
        .insertInto('webhook_keys')
        .values({
          id: keyId,
          tenant_id: req.auth!.tenantId!,
          label,
          secret_enc: encrypt(secret, env.ENCRYPTION_KEY),
          created_by: req.auth!.userId,
        })
        .execute();
      await audit(tx, {
        tenantId: req.auth!.tenantId,
        actorUserId: req.auth!.userId,
        action: 'webhook_key.created',
        target: `key:${keyId}`,
        ...meta(req),
      });
    });
    reply.code(201);
    return { keyId, secret, label };
  });

  app.post<{ Params: { keyId: string } }>(
    '/webhook-keys/:keyId/revoke',
    { preHandler: [app.requireRole('owner', 'admin'), app.denyDemo] },
    async (req, reply) => {
      const updated = await withContext(db, ctx(req), async (tx) => {
        const r = await tx
          .updateTable('webhook_keys')
          .set({ revoked_at: new Date() })
          .where('id', '=', req.params.keyId)
          .where('revoked_at', 'is', null)
          .returning('id')
          .executeTakeFirst();
        if (r) {
          await audit(tx, {
            tenantId: req.auth!.tenantId,
            actorUserId: req.auth!.userId,
            action: 'webhook_key.revoked',
            target: `key:${r.id}`,
            ...meta(req),
          });
        }
        return r;
      });
      if (!updated) throw new AppError('NOT_FOUND', 'Key not found');
      return reply.code(204).send();
    },
  );
}
