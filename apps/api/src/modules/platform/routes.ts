import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import {
  MerchantsQuery,
  PlatformAccessQuery,
  type MerchantsResponse,
  type PlatformTenantsResponse,
} from '@revenue-os/shared';
import { decodeCursor, pageFrom } from '../../lib/paging.js';
import type { Db } from '../../db/client.js';
import { AppError, parse } from '../../lib/errors.js';

/**
 * The only cross-tenant surface. Guarded twice: the route requires the
 * platform_admin JWT role, and the SECURITY DEFINER function re-checks the actor
 * in the database and writes the audit row in the same transaction.
 */
export async function platformRoutes(app: FastifyInstance, { db }: { db: Db }): Promise<void> {
  app.get(
    '/tenants',
    { preHandler: app.requireRole('platform_admin') },
    async (req): Promise<PlatformTenantsResponse> => {
      const { reason } = parse(PlatformAccessQuery, req.query);
      try {
        const { rows } = await sql<{
          id: string;
          name: string;
          slug: string;
          user_count: string;
          created_at: Date;
        }>`
        SELECT * FROM platform_list_tenants(${req.auth!.userId}, ${reason}, ${req.ip ?? null}, ${req.headers['user-agent'] ?? null})
      `.execute(db);
        return {
          tenants: rows.map((r) => ({
            id: r.id,
            name: r.name,
            slug: r.slug,
            userCount: Number(r.user_count),
            createdAt: r.created_at.toISOString(),
          })),
        };
      } catch (e) {
        if ((e as { code?: string }).code === '42501')
          throw new AppError('FORBIDDEN', 'Platform access denied');
        throw e;
      }
    },
  );
}

/* --------------------- operator views (Phase 6) --------------------- */
import { z as zod } from 'zod';
import type { Env } from '../../env.js';
import { resetDemoTenant } from './demo.js';

const Reason = zod.string().trim().min(5).max(200);
const mapPlatformError = (e: unknown): never => {
  const code = (e as { code?: string }).code;
  if (code === '42501') throw new AppError('FORBIDDEN', 'Platform access denied');
  if (code === '22023') throw new AppError('VALIDATION_ERROR', 'A reason is required');
  throw e;
};

export async function operatorRoutes(
  app: FastifyInstance,
  { db, env, clock }: { db: Db; env: Env; clock: () => Date },
) {
  const admin = { preHandler: app.requireRole('platform_admin') };

  app.get('/merchants', admin, async (req): Promise<MerchantsResponse> => {
    const q = parse(MerchantsQuery, req.query);
    const since = new Date(clock().getTime() - q.days * 86_400_000);
    try {
      const { rows } = await sql<{
        tenant_id: string;
        name: string;
        is_demo: boolean;
        journeys: string;
        contacted: string;
        recovered: string;
        holdout: string;
        holdout_converted: string;
        treated_converted: string;
        recovered_revenue_minor: string;
        fees_minor: string;
        wallet_minor: string;
        currency: string;
      }>`SELECT * FROM platform_merchants_overview(${req.auth!.userId}::uuid, ${q.reason}, ${since})`.execute(
        db,
      );
      const merchants = rows.map((r) => {
        const journeys = Number(r.journeys);
        const holdout = Number(r.holdout);
        const treated = journeys - holdout;
        return {
          tenantId: r.tenant_id,
          name: r.name,
          isDemo: r.is_demo,
          journeys,
          contacted: Number(r.contacted),
          recovered: Number(r.recovered),
          treatedRate: treated ? Number(r.treated_converted) / treated : null,
          holdoutRate: holdout ? Number(r.holdout_converted) / holdout : null,
          recoveredRevenueMinor: Number(r.recovered_revenue_minor),
          feesMinor: Number(r.fees_minor),
          walletMinor: Number(r.wallet_minor),
          currency: r.currency,
        };
      });
      const sum = (k: 'journeys' | 'recovered' | 'recoveredRevenueMinor' | 'feesMinor') =>
        merchants.reduce((s, m) => s + m[k], 0);
      // One audited platform call returns every merchant's aggregates (hundreds, not millions),
      // so search/sort/page happen here; the SECURITY DEFINER function stays unchanged.
      const needle = q.q?.toLowerCase();
      const found = needle
        ? merchants.filter((m) => m.name.toLowerCase().includes(needle))
        : merchants;
      const key = (m: (typeof merchants)[number]): string | number =>
        ({
          revenue: m.recoveredRevenueMinor,
          name: m.name.toLowerCase(),
          journeys: m.journeys,
          recovered: m.recovered,
          wallet: m.walletMinor,
        })[q.sort];
      const cmp = (a: [string | number, string], b: [string | number, string]) =>
        a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
      const sign = q.dir === 'asc' ? 1 : -1;
      const sorted = [...found].sort(
        (a, b) => sign * cmp([key(a), a.tenantId], [key(b), b.tenantId]),
      );
      const cursor = q.cursor ? decodeCursor(q.cursor) : undefined;
      let window = sorted;
      if (cursor) {
        const at = (m: (typeof merchants)[number]) =>
          sign * cmp([key(m), m.tenantId], [cursor.v, cursor.id]);
        window =
          cursor.d === 'next'
            ? sorted.filter((m) => at(m) > 0)
            : sorted.filter((m) => at(m) < 0).reverse();
      }
      const p = pageFrom(window.slice(0, q.limit + 1), {
        limit: q.limit,
        cursor,
        key: (m) => [key(m), m.tenantId],
      });
      return {
        days: q.days,
        items: p.rows,
        nextCursor: p.nextCursor,
        prevCursor: p.prevCursor,
        total: found.length,
        totals: {
          merchants: merchants.length,
          journeys: sum('journeys'),
          recovered: sum('recovered'),
          recoveredRevenueMinor: sum('recoveredRevenueMinor'),
          feesMinor: sum('feesMinor'),
          currency: 'USD',
        },
      };
    } catch (e) {
      return mapPlatformError(e);
    }
  });

  app.get('/merchants/:id', admin, async (req) => {
    const { id } = parse(zod.object({ id: zod.string().uuid() }).strict(), req.params);
    const q = parse(
      zod
        .object({ reason: Reason, days: zod.coerce.number().int().min(1).max(365).default(30) })
        .strict(),
      req.query,
    );
    try {
      const { rows } = await sql<{ r: Record<string, unknown> | null }>`
        SELECT platform_merchant_detail(${req.auth!.userId}::uuid, ${q.reason}, ${id}::uuid, ${new Date(clock().getTime() - q.days * 86_400_000)}) AS r`.execute(
        db,
      );
      if (!rows[0]?.r) throw new AppError('NOT_FOUND', 'Merchant not found');
      return rows[0].r;
    } catch (e) {
      return mapPlatformError(e);
    }
  });

  // Resetting re-seeds a whole store: cheap to abuse, so tightly limited.
  app.post(
    '/demo/reset',
    {
      ...admin,
      config: { rateLimit: { max: env.DEMO_RESET_PER_10MIN, timeWindow: '10 minutes' } },
    },
    async (req) => {
      const { reason } = parse(zod.object({ reason: Reason }).strict(), req.body ?? {});
      try {
        return {
          status: 'reset',
          ...(await resetDemoTenant(db, env, req.auth!.userId, reason, clock())),
        };
      } catch (e) {
        return mapPlatformError(e);
      }
    },
  );
}
