import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { newcombeDiff } from '../src/modules/billing/stats.js';
import { makeApp, ownerQuery, register, resetDb, seedFx } from './helpers.js';

let app: FastifyInstance;
let token: string;
let tenantId: string;

beforeAll(async () => {
  app = await makeApp({}, { clock: () => new Date('2026-12-20T00:00:00Z') });
});
afterAll(async () => {
  await app.close();
});

/** Synthetic cohort: n journeys per group, `conv` of them bought (status recovered/cancelled). */
async function cohort(
  group: 'treated' | 'holdout',
  n: number,
  conv: number,
  opts: { startedAt?: string; orderMinor?: number } = {},
) {
  for (let i = 0; i < n; i++) {
    const ext = `${group}_${i}_${Math.random().toString(36).slice(2, 8)}`;
    const c = await ownerQuery(
      `INSERT INTO checkouts (tenant_id, source, external_id, status, currency, total_minor) VALUES ($1, 'generic', $2, $3, 'EUR', 5000) RETURNING id`,
      [tenantId, ext, i < conv ? 'completed' : 'abandoned'],
    );
    let orderId: string | null = null;
    if (i < conv) {
      const o = await ownerQuery(
        `INSERT INTO orders (tenant_id, source, external_id, checkout_external_id, currency, total_minor, source_created_at, source_updated_at)
         VALUES ($1, 'generic', $2, $2, 'EUR', $3, '2026-12-02T10:00:00Z', '2026-12-02T10:00:00Z') RETURNING id`,
        [tenantId, ext, opts.orderMinor ?? 5000],
      );
      orderId = o.rows[0].id;
    }
    const started = opts.startedAt ?? '2026-12-01T10:00:00Z';
    await ownerQuery(
      `INSERT INTO recovery_journeys (tenant_id, checkout_id, status, is_holdout, holdout_bucket, started_at, expires_at, recovered_order_id)
       VALUES ($1, $2, $3, $4, 1, $5, $5::timestamptz + interval '72 hours', $6)`,
      [
        tenantId,
        c.rows[0].id,
        i < conv ? 'recovered' : 'expired',
        group === 'holdout',
        started,
        orderId,
      ],
    );
  }
}

beforeEach(async () => {
  await resetDb();
  await seedFx();
  const r = await register(app);
  token = r.body.accessToken;
  tenantId = r.body.user.tenantId;
});

const report = (q = 'from=2026-12-01&to=2026-12-10') =>
  app.inject({
    method: 'GET',
    url: `/api/v1/reports/incrementality?${q}`,
    headers: { authorization: `Bearer ${token}` },
  });

describe('incrementality report (treated vs holdout, intent-to-treat)', () => {
  it('computes rates, absolute + relative lift with the Newcombe 95% CI and a p-value', async () => {
    await cohort('treated', 70, 56);
    await cohort('holdout', 80, 48);
    const r = (await report()).json();
    expect(r.treated).toMatchObject({ journeys: 70, converted: 56, rate: 0.8 });
    expect(r.holdout).toMatchObject({ journeys: 80, converted: 48, rate: 0.6 });
    const ref = newcombeDiff(56, 70, 48, 80);
    expect(r.lift.absolute).toBeCloseTo(0.2, 10);
    expect(r.lift.ci95).toEqual([expect.closeTo(ref.low!, 10), expect.closeTo(ref.high!, 10)]);
    expect(r.lift.relative).toBeCloseTo(0.2 / 0.6, 10);
    expect(r.lift.pValue).toBeCloseTo(0.0081, 3);
    expect(r.significant).toBe(true);
    expect(r.method).toMatch(/intent-to-treat/i);
  });

  it('incremental revenue = (revenue/journey treated - holdout) x treated journeys, in billing currency', async () => {
    await cohort('treated', 10, 5, { orderMinor: 10000 });
    await cohort('holdout', 10, 2, { orderMinor: 10000 });
    const r = (await report()).json();
    // per journey: treated 5*105.00/10 = 52.50 USD, holdout 2*105.00/10 = 21.00 USD; x10 = 315.00 USD
    expect(r.revenue).toMatchObject({
      currency: 'USD',
      treatedPerJourneyMinor: 5250,
      holdoutPerJourneyMinor: 2100,
      incrementalMinor: 31500,
    });
  });

  it('flags insufficient data for small holdouts and excludes windows still open', async () => {
    await cohort('treated', 20, 5);
    await cohort('holdout', 3, 0);
    await cohort('treated', 5, 5, { startedAt: '2026-12-18T10:00:00Z' }); // window still open at "now"
    const r = (await report('from=2026-12-01&to=2026-12-19')).json();
    expect(r.treated.journeys).toBe(20);
    expect(r.excludedOpenWindows).toBe(5);
    expect(r.insufficientData).toBe(true);
    expect(r.significant).toBe(false);
  });

  it('is tenant-scoped and validates the range', async () => {
    await cohort('treated', 10, 5);
    const other = await register(app, 'b@b.test', 'Tenant B');
    const o = await app.inject({
      method: 'GET',
      url: '/api/v1/reports/incrementality?from=2026-12-01&to=2026-12-10',
      headers: { authorization: `Bearer ${other.body.accessToken}` },
    });
    expect(o.json().treated.journeys).toBe(0);
    expect((await report('from=2026-12-10&to=2026-12-01')).statusCode).toBe(400);
  });
});
