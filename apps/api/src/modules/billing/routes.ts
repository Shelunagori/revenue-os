import type { FastifyInstance, FastifyRequest } from 'fastify';
import { journeyEvent } from '../journeys/events.js';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  BillingSettingsBody,
  IncrementalityQuery,
  TopupBody,
  type CreditsResponse,
  type LedgerResponse,
  type WalletResponse,
} from '@revenue-os/shared';
import { withContext, type Db } from '../../db/client.js';
import { audit } from '../../lib/audit.js';
import { decrypt } from '../../lib/crypto.js';
import { AppError, parse } from '../../lib/errors.js';
import type { JourneyDeps } from '../journeys/deps.js';
import { getSettings, useSimulated } from '../journeys/settings.js';
import { isPreviewBot } from './links.js';
import { ensureAccounts, walletState } from './ledger.js';
import { incrementality } from './report.js';
import { applyTopupStatus } from './topups.js';

type Clock = () => Date;
const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);

export async function billingRoutes(
  app: FastifyInstance,
  { db, deps, clock }: { db: Db; deps: JourneyDeps; clock: Clock },
) {
  const ctx = (req: FastifyRequest) => ({ tenantId: req.auth!.tenantId, userId: req.auth!.userId });
  const meta = (req: FastifyRequest) => ({
    ip: req.ip ?? null,
    userAgent: req.headers['user-agent'] ?? null,
  });
  const read = { preHandler: app.requireRole('owner', 'admin', 'agent') };
  const owner = { preHandler: app.requireRole('owner') };

  app.get('/billing/wallet', read, async (req): Promise<WalletResponse> =>
    withContext(db, ctx(req), (tx) => walletState(tx, req.auth!.tenantId!)),
  );

  app.get('/billing/ledger', read, async (req): Promise<LedgerResponse> => {
    const rows = await withContext(db, ctx(req), (tx) =>
      tx
        .selectFrom('journal_entries as e')
        .innerJoin('journal_postings as p', 'p.entry_id', 'e.id')
        .innerJoin('ledger_accounts as a', 'a.id', 'p.account_id')
        .select([
          'e.id',
          'e.kind',
          'e.description',
          'e.fx',
          'e.created_at',
          'p.amount_minor',
          'p.currency',
        ])
        .where('a.kind', '=', 'merchant_wallet')
        .orderBy('e.created_at', 'desc')
        .orderBy('e.id', 'desc')
        .limit(200)
        .execute(),
    );
    return {
      entries: rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        description: r.description,
        walletAmountMinor: Number(r.amount_minor),
        currency: r.currency,
        fx: (r.fx as Record<string, unknown> | null) ?? null,
        createdAt: iso(r.created_at)!,
      })),
    };
  });

  app.get('/billing/credits', read, async (req): Promise<CreditsResponse> => {
    const rows = await withContext(db, ctx(req), (tx) =>
      tx
        .selectFrom('credits as c')
        .innerJoin('orders as o', 'o.id', 'c.order_id')
        .select([
          'c.id',
          'o.external_id',
          'c.status',
          'c.reasons',
          'c.order_amount_minor',
          'c.order_currency',
          'c.fee_minor',
          'c.fee_currency',
          'c.reversed_fee_minor',
          'c.shopify_tagged_at',
          'c.evaluated_at',
        ])
        .orderBy('c.created_at', 'desc')
        .limit(200)
        .execute(),
    );
    return {
      credits: rows.map((r) => ({
        id: r.id,
        orderExternalId: r.external_id,
        status: r.status,
        reasons: r.reasons,
        orderAmountMinor: r.order_amount_minor === null ? null : Number(r.order_amount_minor),
        orderCurrency: r.order_currency,
        feeMinor: r.fee_minor === null ? null : Number(r.fee_minor),
        feeCurrency: r.fee_currency,
        reversedFeeMinor: Number(r.reversed_fee_minor),
        taggedOnShopify: !!r.shopify_tagged_at,
        evaluatedAt: iso(r.evaluated_at),
      })),
    };
  });

  app.get('/settings/billing', read, async (req) =>
    withContext(db, ctx(req), async (tx) => {
      const s = await tx
        .selectFrom('tenant_settings')
        .select(['fee_bps', 'billing_currency'])
        .where('tenant_id', '=', req.auth!.tenantId!)
        .executeTakeFirst();
      return {
        feePercent: (s?.fee_bps ?? 1500) / 100,
        billingCurrency: s?.billing_currency ?? 'USD',
      };
    }),
  );

  app.put(
    '/settings/billing',
    { preHandler: [app.requireRole('owner'), app.denyDemo] },
    async (req) => {
      const { feePercent } = parse(BillingSettingsBody, req.body);
      const bps = Math.round(feePercent * 100);
      return withContext(db, ctx(req), async (tx) => {
        await tx
          .insertInto('tenant_settings')
          .values({ tenant_id: req.auth!.tenantId!, fee_bps: bps })
          .onConflict((oc) =>
            oc.column('tenant_id').doUpdateSet({ fee_bps: bps, updated_at: new Date() }),
          )
          .execute();
        await audit(tx, {
          tenantId: req.auth!.tenantId,
          actorUserId: req.auth!.userId,
          action: 'settings.billing_updated',
          meta: { fee_bps: bps },
          ...meta(req),
        });
        return { feePercent: bps / 100 };
      });
    },
  );

  /* ------------------------------- top-ups --------------------------------- */
  app.post('/billing/topups', owner, async (req, reply) => {
    const body = parse(TopupBody, req.body);
    const now = clock();
    const plan = await withContext(db, ctx(req), async (tx) => {
      const { currency } = await ensureAccounts(tx, req.auth!.tenantId!);
      const settings = await getSettings(tx, req.auth!.tenantId!);
      const shop = await tx
        .selectFrom('shopify_shops')
        .select(['shop_domain', 'access_token_enc'])
        .where('uninstalled_at', 'is', null)
        .where('access_token_enc', 'is not', null)
        .executeTakeFirst();
      // demo stores never create real Shopify charges
      const viaShopify =
        !!shop && !(await useSimulated(tx, req.auth!.tenantId!, settings, deps.env, shop));
      if (viaShopify && body.simulated)
        throw new AppError('VALIDATION_ERROR', 'Shopify merchants top up on their Shopify bill');
      const t = await tx
        .insertInto('topups')
        .values({
          tenant_id: req.auth!.tenantId!,
          provider: viaShopify ? 'shopify' : 'simulated',
          amount_minor: body.amountMajor * 100,
          currency,
          test: viaShopify ? deps.env.SHOPIFY_BILLING_TEST : false,
          created_by: req.auth!.userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      if (!viaShopify) {
        await applyTopupStatus(tx, req.auth!.tenantId!, t.id, 'active', now, req.auth!.userId);
        return { topupId: t.id, status: 'active' as const };
      }
      await audit(tx, {
        tenantId: req.auth!.tenantId,
        actorUserId: req.auth!.userId,
        action: 'billing.topup_started',
        target: `topup:${t.id}`,
        ...meta(req),
      });
      return {
        topupId: t.id,
        status: 'pending' as const,
        shop: shop!.shop_domain,
        token: decrypt(shop!.access_token_enc!, deps.env.ENCRYPTION_KEY),
      };
    });
    if (plan.status === 'active')
      return reply.code(201).send({ topupId: plan.topupId, status: 'active' });

    const charge = await deps.shopify.createOneTimeCharge(plan.shop!, plan.token!, {
      name: `Revenue OS wallet top-up $${body.amountMajor}`,
      amount: `${body.amountMajor}.00`,
      returnUrl: `${deps.env.APP_URL}/api/v1/billing/topups/${plan.topupId}/return`,
      test: deps.env.SHOPIFY_BILLING_TEST,
    });
    await withContext(db, ctx(req), (tx) =>
      tx
        .updateTable('topups')
        .set({ provider_ref: charge.id })
        .where('id', '=', plan.topupId)
        .execute(),
    );
    return reply
      .code(201)
      .send({ topupId: plan.topupId, status: 'pending', confirmationUrl: charge.confirmationUrl });
  });

  // Shopify redirects the merchant here after approving/declining. The query is NOT
  // trusted: we ask Shopify for the charge status before crediting anything.
  app.get('/billing/topups/:id/return', async (req, reply) => {
    const { id } = parse(z.object({ id: z.string().uuid() }).strict(), req.params);
    const done = (q: string) => reply.redirect(`${deps.env.APP_URL}/dashboard?topup=${q}`, 302);
    const { rows } = await sql<{
      tenant_id: string;
    }>`SELECT * FROM topup_tenant(${id}::uuid)`.execute(db);
    const tenantId = rows[0]?.tenant_id;
    if (!tenantId) return done('unknown');
    const c = { tenantId, userId: null };
    const info = await withContext(db, c, async (tx) => {
      const t = await tx
        .selectFrom('topups')
        .select(['provider', 'provider_ref', 'status'])
        .where('id', '=', id)
        .executeTakeFirst();
      const shop = await tx
        .selectFrom('shopify_shops')
        .select(['shop_domain', 'access_token_enc'])
        .where('access_token_enc', 'is not', null)
        .executeTakeFirst();
      return { t, shop };
    });
    if (
      !info.t ||
      info.t.provider !== 'shopify' ||
      !info.t.provider_ref ||
      !info.shop?.access_token_enc
    )
      return done('unknown');
    if (info.t.status === 'active') return done('ok');
    const charge = await deps.shopify.getOneTimeCharge(
      info.shop.shop_domain,
      decrypt(info.shop.access_token_enc, deps.env.ENCRYPTION_KEY),
      info.t.provider_ref,
    );
    const status = charge.status.toUpperCase();
    const mapped =
      status === 'ACTIVE'
        ? 'active'
        : status === 'DECLINED'
          ? 'declined'
          : status === 'EXPIRED'
            ? 'expired'
            : null;
    if (!mapped) return done('pending');
    const r = await withContext(db, c, (tx) => applyTopupStatus(tx, tenantId, id, mapped, clock()));
    return done(r === 'credited' || r === 'already' ? 'ok' : r);
  });

  /* ------------------------------- report ---------------------------------- */
  app.get('/reports/incrementality', read, async (req) => {
    const q = parse(IncrementalityQuery, req.query);
    return withContext(db, ctx(req), (tx) =>
      incrementality(tx, req.auth!.tenantId!, q.from, q.to, clock()),
    );
  });
}

/** Public tracked-link redirect: <base>/r/<token>. Records the click (bots flagged). */
export async function linkRoutes(
  app: FastifyInstance,
  { db, clock = () => new Date() }: { db: Db; clock?: Clock },
) {
  app.get('/r/:token', async (req, reply) => {
    const { token } = parse(
      z.object({ token: z.string().regex(/^[A-Za-z0-9]{12}$/) }).strict(),
      req.params,
    );
    const { rows } = await sql<{ tenant_id: string; journey_id: string; target_url: string }>`
      SELECT * FROM tracked_link_resolve(${token})`.execute(db);
    const link = rows[0];
    if (!link) throw new AppError('NOT_FOUND', 'Link not found');
    const isBot = isPreviewBot(req.headers['user-agent'], req.method);
    const now = clock();
    await withContext(db, { tenantId: link.tenant_id, userId: null }, async (tx) => {
      await tx
        .insertInto('link_clicks')
        .values({
          tenant_id: link.tenant_id,
          token,
          journey_id: link.journey_id,
          is_bot: isBot,
          clicked_at: now,
        })
        .execute();
      // the shopper's timeline shows human clicks only (link-preview bots are noise)
      if (!isBot) await journeyEvent(tx, link.tenant_id, link.journey_id, 'link_clicked');
    });
    return reply.header('cache-control', 'no-store').redirect(link.target_url, 302);
  });
}
