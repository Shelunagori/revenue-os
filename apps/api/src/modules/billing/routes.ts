import type { FastifyInstance, FastifyRequest } from 'fastify';
import { journeyEvent } from '../journeys/events.js';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  BillingSettingsBody,
  CreditsQuery,
  LedgerQuery,
  IncrementalityQuery,
  IncrementalitySeriesQuery,
  type IncrementalitySeriesResponse,
  TopupBody,
  type CreditsResponse,
  type LedgerResponse,
  type WalletResponse,
} from '@revenue-os/shared';
import { withContext, type Db } from '../../db/client.js';
import { audit } from '../../lib/audit.js';
import { AppError, parse } from '../../lib/errors.js';
import { shopAccessToken, ShopReauthError } from '../shopify/tokens.js';
import type { JourneyDeps } from '../journeys/deps.js';
import { getSettings, useSimulated } from '../journeys/settings.js';
import { isPreviewBot } from './links.js';
import { ensureAccounts, walletState } from './ledger.js';
import { decodeCursor, effectiveDir, keysetWhere, pageFrom } from '../../lib/paging.js';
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
    const q = parse(LedgerQuery, req.query);
    return withContext(db, ctx(req), async (tx) => {
      const cursor = q.cursor ? decodeCursor(q.cursor) : undefined;
      // balance after each entry = running sum over ALL wallet postings (filters apply outside)
      const inner = sql`(
        SELECT e.id, e.kind, e.description, e.fx, e.created_at, e.order_id, p.amount_minor, p.currency,
          (extract(epoch FROM e.created_at) * 1000000)::bigint AS s,
          sum(p.amount_minor) OVER (ORDER BY e.created_at, e.id) AS balance_after
        FROM journal_entries e
        JOIN journal_postings p ON p.entry_id = e.id
        JOIN ledger_accounts a ON a.id = p.account_id AND a.kind = 'merchant_wallet'
      ) x`;
      const where = [sql`true`];
      if (q.kind) where.push(sql`x.kind = ${q.kind}`);
      const paged = cursor ? [...where, keysetWhere(sql`x.s`, sql`x.id`, cursor, q.dir)] : where;
      const dir = effectiveDir(q.dir, cursor) === 'asc' ? sql`ASC` : sql`DESC`;
      const [rows, total] = await Promise.all([
        sql<{
          id: string;
          kind: 'topup' | 'fee' | 'fee_reversal';
          description: string;
          fx: Record<string, unknown> | null;
          created_at: Date;
          amount_minor: string;
          currency: string;
          s: string;
          balance_after: string;
          order_external_id: string | null;
        }>`SELECT x.*, o.external_id AS order_external_id FROM ${inner}
          LEFT JOIN orders o ON o.id = x.order_id
          WHERE ${sql.join(paged, sql` AND `)} ORDER BY x.s ${dir}, x.id ${dir} LIMIT ${q.limit + 1}`.execute(
          tx,
        ),
        sql<{
          n: number;
        }>`SELECT count(*)::int AS n FROM ${inner} WHERE ${sql.join(where, sql` AND `)}`.execute(
          tx,
        ),
      ]);
      const p = pageFrom(rows.rows, { limit: q.limit, cursor, key: (r) => [Number(r.s), r.id] });
      return {
        items: p.rows.map((r) => ({
          id: r.id,
          kind: r.kind,
          description: r.description,
          walletAmountMinor: Number(r.amount_minor),
          currency: r.currency,
          fx: r.fx ?? null,
          createdAt: iso(r.created_at)!,
          orderExternalId: r.order_external_id,
          balanceAfterMinor: Number(r.balance_after),
        })),
        nextCursor: p.nextCursor,
        prevCursor: p.prevCursor,
        total: total.rows[0]?.n ?? 0,
      };
    });
  });

  app.get('/billing/credits', read, async (req): Promise<CreditsResponse> => {
    const q = parse(CreditsQuery, req.query);
    return withContext(db, ctx(req), async (tx) => {
      const cursor = q.cursor ? decodeCursor(q.cursor) : undefined;
      const S = sql`(extract(epoch FROM c.created_at) * 1000000)::bigint`;
      const where = [sql`true`];
      if (q.status) where.push(sql`c.status = ${q.status}`);
      if (q.q)
        where.push(
          sql`o.external_id ILIKE ${`%${q.q.replace(/[\\%_]/g, (m: string) => `\\${m}`)}%`}`,
        );
      const paged = cursor ? [...where, keysetWhere(S, sql`c.id`, cursor, q.dir)] : where;
      const dir = effectiveDir(q.dir, cursor) === 'asc' ? sql`ASC` : sql`DESC`;
      const FROM = sql`credits c JOIN orders o ON o.id = c.order_id`;
      const [rows, total] = await Promise.all([
        sql<{
          id: string;
          external_id: string;
          status: 'pending' | 'credited' | 'not_credited';
          reasons: string[];
          order_amount_minor: string | null;
          order_currency: string | null;
          fee_minor: string | null;
          fee_currency: string | null;
          reversed_fee_minor: string;
          shopify_tagged_at: Date | null;
          evaluated_at: Date | null;
          s: string;
        }>`SELECT c.id, o.external_id, c.status, c.reasons, c.order_amount_minor, c.order_currency, c.fee_minor,
            c.fee_currency, c.reversed_fee_minor, c.shopify_tagged_at, c.evaluated_at, ${S}::text AS s
          FROM ${FROM} WHERE ${sql.join(paged, sql` AND `)} ORDER BY ${S} ${dir}, c.id ${dir} LIMIT ${q.limit + 1}`.execute(
          tx,
        ),
        sql<{
          n: number;
        }>`SELECT count(*)::int AS n FROM ${FROM} WHERE ${sql.join(where, sql` AND `)}`.execute(tx),
      ]);
      const p = pageFrom(rows.rows, { limit: q.limit, cursor, key: (r) => [Number(r.s), r.id] });
      return {
        items: p.rows.map((r) => ({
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
        nextCursor: p.nextCursor,
        prevCursor: p.prevCursor,
        total: total.rows[0]?.n ?? 0,
      };
    });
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

  /** Valid (refreshed if needed) token for the tenant's shop; plain-language errors. */
  const shopifyToken = async (tenantId: string, shop: string, now: Date) => {
    try {
      const t = await shopAccessToken(db, deps, { tenantId, shop }, now);
      if (t) return t;
    } catch (e) {
      if (e instanceof ShopReauthError)
        throw new AppError(
          'CONFLICT',
          'Reconnect your Shopify store in Integrations, then try again.',
        );
      throw e;
    }
    throw new AppError('CONFLICT', 'No connected Shopify store');
  };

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
      };
    });
    if (plan.status === 'active')
      return reply.code(201).send({ topupId: plan.topupId, status: 'active' });
    const access = await shopifyToken(req.auth!.tenantId!, plan.shop!, now);

    const charge = await deps.shopify.createOneTimeCharge(access.shop, access.token, {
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
    const access = await shopifyToken(tenantId, info.shop.shop_domain, clock()).catch(() => null);
    if (!access) return done('unknown');
    const charge = await deps.shopify.getOneTimeCharge(
      access.shop,
      access.token,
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

  // Rolling 30-day lift ending each of the last N weeks, in one request (was N client calls).
  app.get(
    '/reports/incrementality/series',
    read,
    async (req): Promise<IncrementalitySeriesResponse> => {
      const { weeks } = parse(IncrementalitySeriesQuery, req.query);
      const now = clock();
      const day = (d: Date) => d.toISOString().slice(0, 10);
      return withContext(db, ctx(req), async (tx) => {
        const points: IncrementalitySeriesResponse['points'] = [];
        for (let i = weeks - 1; i >= 0; i--) {
          const to = new Date(now.getTime() - i * 7 * 86_400_000);
          const from = new Date(to.getTime() - 30 * 86_400_000);
          const r = await incrementality(tx, req.auth!.tenantId!, day(from), day(to), now);
          points.push({
            to: day(to),
            lift: r.lift.absolute,
            ci95: (r.lift.ci95 as [number, number] | null) ?? null,
            insufficientData: r.insufficientData,
          });
        }
        return { points };
      });
    },
  );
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
