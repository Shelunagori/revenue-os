import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { abandonedEvent, createKey, PHONE, saleEvent, sendGeneric } from './fixtures/generic.js';
import {
  appClient,
  makeApp,
  ownerQuery,
  RecordingQueue,
  register,
  resetDb,
  runJourneys,
  seedFx,
  testDb,
} from './helpers.js';

let app: FastifyInstance;
let queue: RecordingQueue;
let token: string;
let tenantId: string;
let key: { keyId: string; secret: string };
const T = (iso: string) => new Date(iso);
// app clock for human-facing endpoints (link clicks, simulator): between SMS 1 (10:30) and the orders (11:00)
let clockNow = new Date('2026-12-01T10:40:00Z');
const auth = () => ({ authorization: `Bearer ${token}` });

beforeAll(async () => {
  queue = new RecordingQueue();
  app = await makeApp({}, { queue, clock: () => clockNow });
});
afterAll(async () => {
  await app.close();
});

async function setup(topup: number | false = 100) {
  clockNow = new Date('2026-12-01T10:40:00Z');
  await resetDb();
  queue.jobs = [];
  await seedFx();
  const r = await register(app, 'owner@acme.test', 'Acme Store', { topup });
  token = r.body.accessToken;
  tenantId = r.body.user.tenantId;
  await app.inject({
    method: 'PUT',
    url: '/api/v1/settings/journey',
    headers: auth(),
    payload: { holdoutPercent: 0 },
  });
  key = await createKey(app, token);
}
beforeEach(() => setup());

const run = async (...isos: string[]) => {
  for (const i of isos) await runJourneys(queue, T(i));
};
const wallet = async () =>
  (await app.inject({ method: 'GET', url: '/api/v1/billing/wallet', headers: auth() })).json();
const credit = async () => (await ownerQuery('SELECT * FROM credits')).rows[0];
const trackedUrl = async (step = 'sms1') => {
  const body = (await ownerQuery(`SELECT body FROM outbound_messages WHERE step = $1`, [step]))
    .rows[0].body as string;
  return /https?:\/\/\S+\/r\/[A-Za-z0-9]{12}/.exec(body)![0];
};
const click = (
  url: string,
  ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
) => app.inject({ method: 'GET', url: new URL(url).pathname, headers: { 'user-agent': ua } });

async function contactedJourney(o: { voice?: boolean } = {}) {
  await sendGeneric(app, key, abandonedEvent({ sms: true, voice: o.voice ?? false }));
  await run('2026-12-01T10:01:00Z', '2026-12-01T10:30:00Z');
}

describe('wallet + ledger', () => {
  it('simulated top-up credits the wallet with a balanced entry and an audit row', async () => {
    expect(await wallet()).toMatchObject({
      currency: 'USD',
      balanceMinor: 10000,
      debtMinor: 0,
      paused: false,
    });
    const e = (
      await ownerQuery(
        `SELECT e.kind, sum(p.amount_minor)::int AS s, count(*)::int AS n FROM journal_entries e JOIN journal_postings p ON p.entry_id = e.id GROUP BY e.id`,
      )
    ).rows;
    expect(e).toEqual([{ kind: 'topup', s: 0, n: 2 }]);
    expect(
      (await ownerQuery(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'billing.topup'`))
        .rows[0].n,
    ).toBe(1);
  });

  it('only the four ISFY amounts are allowed', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/billing/topups',
      headers: auth(),
      payload: { amountMajor: 75 },
    });
    expect(r.statusCode).toBe(400);
  });

  async function asApp(tenant: string, q: string, params: unknown[] = []) {
    const c = appClient();
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
      const r = await c.query(q, params);
      await c.query('COMMIT');
      return r;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      await c.end();
    }
  }

  it('the database rejects unbalanced entries, edits, deletes and direct balance changes', async () => {
    const acc = (await ownerQuery(`SELECT id FROM ledger_accounts WHERE kind = 'merchant_wallet'`))
      .rows[0].id;
    await expect(
      asApp(
        tenantId,
        `WITH e AS (INSERT INTO journal_entries (tenant_id, kind, idempotency_key, description) VALUES ($1, 'fee', 'x1', 'bad') RETURNING id)
         INSERT INTO journal_postings (entry_id, tenant_id, account_id, amount_minor, currency) SELECT id, $1, $2, -500, 'USD' FROM e`,
        [tenantId, acc],
      ),
    ).rejects.toThrow(/unbalanced/);
    await expect(
      asApp(
        tenantId,
        `INSERT INTO journal_entries (tenant_id, kind, idempotency_key, description) VALUES ($1, 'fee', 'x2', 'empty')`,
        [tenantId],
      ),
    ).rejects.toThrow(/unbalanced/);
    await expect(asApp(tenantId, `UPDATE journal_entries SET description = 'x'`)).rejects.toThrow(
      /permission denied|append-only/,
    );
    await expect(ownerQuery(`UPDATE journal_postings SET amount_minor = 1`)).rejects.toThrow(
      /append-only/,
    );
    await expect(ownerQuery(`DELETE FROM journal_entries`)).rejects.toThrow(/append-only/);
    await expect(
      asApp(tenantId, `UPDATE ledger_accounts SET balance_minor = 99999999`),
    ).rejects.toThrow(/permission denied/);
    await expect(
      asApp(
        tenantId,
        `WITH e AS (INSERT INTO journal_entries (tenant_id, kind, idempotency_key, description) VALUES ($1, 'fee', 'x3', 'ccy') RETURNING id)
         INSERT INTO journal_postings (entry_id, tenant_id, account_id, amount_minor, currency) SELECT id, $1, $2, 5, 'EUR' FROM e`,
        [tenantId, acc],
      ),
    ).rejects.toThrow(/currency/);
  });

  it('50 concurrent fees on one wallet: no lost update, cache == sum of postings, idempotent replays', async () => {
    const { postEntry } = await import('../src/modules/billing/ledger.js');
    const { withContext } = await import('../src/db/client.js');
    const post = (i: number) =>
      withContext(testDb(), { tenantId, userId: null }, (tx) =>
        postEntry(tx, {
          tenantId,
          kind: 'fee',
          idempotencyKey: `race:${i % 25}`,
          description: 'race',
          debitWallet: 100,
          creditKind: 'platform_revenue',
          currency: 'USD',
        }),
      );
    await Promise.all(Array.from({ length: 50 }, (_, i) => post(i)));
    const w = await wallet();
    expect(w.balanceMinor).toBe(10000 - 25 * 100); // 25 distinct keys, each charged once
    const chk = (
      await ownerQuery(`SELECT a.kind, a.balance_minor::bigint AS cached, COALESCE(SUM(p.amount_minor), 0)::bigint AS summed
      FROM ledger_accounts a LEFT JOIN journal_postings p ON p.account_id = a.id GROUP BY a.id`)
    ).rows;
    for (const r of chk) expect(r.cached, r.kind).toBe(r.summed);
    expect(
      (await ownerQuery(`SELECT COALESCE(SUM(amount_minor), 0)::int AS s FROM journal_postings`))
        .rows[0].s,
    ).toBe(0);
  });
});

describe('tracked recovery links', () => {
  it('SMS carries a tracked short link that 302s to the recovery URL and records the click', async () => {
    await contactedJourney();
    const url = await trackedUrl();
    expect((await ownerQuery(`SELECT body FROM outbound_messages`)).rows[0].body).not.toContain(
      'shop.example',
    );
    const r = await click(url);
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toBe('https://shop.example/r/1');
    expect((await ownerQuery('SELECT is_bot FROM link_clicks')).rows).toEqual([{ is_bot: false }]);
    // a human click is on the shopper's timeline
    expect(
      (
        await ownerQuery(
          `SELECT count(*)::int AS n FROM journey_events WHERE type = 'link_clicked'`,
        )
      ).rows[0].n,
    ).toBe(1);
  });

  it('preview bots are recorded as bots; unknown tokens are 404', async () => {
    await contactedJourney();
    await click(await trackedUrl(), 'facebookexternalhit/1.1');
    expect((await ownerQuery('SELECT is_bot FROM link_clicks')).rows).toEqual([{ is_bot: true }]);
    expect(
      (
        await ownerQuery(
          `SELECT count(*)::int AS n FROM journey_events WHERE type = 'link_clicked'`,
        )
      ).rows[0].n,
    ).toBe(0); // bot previews never show up as a click
    expect((await app.inject({ method: 'GET', url: '/r/AAAAAAAAAAAA' })).statusCode).toBe(404);
  });
});

describe('credit rules (ISFY "credited by link")', () => {
  it('link clicked, then order within 72h: credited, 15% fee converted EUR->USD with the ECB rate stored', async () => {
    await contactedJourney();
    await click(await trackedUrl());
    await sendGeneric(
      app,
      key,
      saleEvent({ occurredAt: '2026-12-01T11:00:00Z', amountMinor: 5000 }),
    );
    await run('2026-12-01T11:01:00Z', '2026-12-01T11:02:00Z');
    const c = await credit();
    expect(c).toMatchObject({
      status: 'credited',
      reasons: ['link_click'],
      fee_bps: 1500,
      order_amount_minor: '5000',
      order_currency: 'EUR',
      fee_currency: 'USD',
    });
    expect(Number(c.fee_minor)).toBe(788); // 50.00 EUR * 1.05 = 52.50 USD * 15% = 7.875 -> 7.88
    const e = (await ownerQuery(`SELECT fx FROM journal_entries WHERE kind = 'fee'`)).rows[0];
    expect(e.fx).toMatchObject({
      source: 'ECB',
      from: 'EUR',
      to: 'USD',
      rate: 1.05,
      rate_date: '2026-11-30',
      order_amount_minor: 5000,
      converted_minor: 5250,
    });
    expect((await wallet()).balanceMinor).toBe(10000 - 788);
  });

  it('SMS delivered alone is NOT enough', async () => {
    await contactedJourney();
    await sendGeneric(app, key, saleEvent({ occurredAt: '2026-12-01T11:00:00Z' }));
    await run('2026-12-01T11:01:00Z');
    expect(await credit()).toMatchObject({ status: 'not_credited', reasons: [] });
    expect((await wallet()).balanceMinor).toBe(10000);
  });

  it('a bot "click" is not a click', async () => {
    await contactedJourney();
    await click(await trackedUrl(), 'WhatsApp/2.23.20.0');
    await sendGeneric(app, key, saleEvent({ occurredAt: '2026-12-01T11:00:00Z' }));
    await run('2026-12-01T11:01:00Z');
    expect((await credit()).status).toBe('not_credited');
  });

  it('a click AFTER the order does not credit it', async () => {
    await contactedJourney();
    const url = await trackedUrl();
    await sendGeneric(app, key, saleEvent({ occurredAt: '2026-12-01T11:00:00Z' }));
    await ownerQuery(`SELECT 1`);
    await click(url); // clicked_at = wall clock now (> order time)
    await ownerQuery(`UPDATE link_clicks SET clicked_at = '2026-12-01T11:30:00Z'`);
    await run('2026-12-01T11:31:00Z');
    expect((await credit()).status).toBe('not_credited');
  });

  it('our discount code redeemed: credited', async () => {
    await contactedJourney();
    await run('2026-12-01T12:00:00Z', '2026-12-02T10:00:00Z');
    const code = (await ownerQuery('SELECT code FROM discount_codes')).rows[0].code;
    await sendGeneric(
      app,
      key,
      saleEvent({ occurredAt: '2026-12-02T11:00:00Z', discountCode: code }),
    );
    await run('2026-12-02T11:01:00Z');
    expect(await credit()).toMatchObject({ status: 'credited', reasons: ['discount_code'] });
  });

  it('answered call before the order: credited', async () => {
    await contactedJourney({ voice: true });
    await run('2026-12-01T12:00:00Z', '2026-12-01T12:01:00Z');
    const callId = (await ownerQuery('SELECT id FROM calls')).rows[0].id;
    await app.inject({
      method: 'POST',
      url: `/api/v1/simulator/calls/${callId}/answer`,
      headers: auth(),
      payload: { answeredBy: 'human' },
    });
    await ownerQuery(`UPDATE calls SET answered_at = '2026-12-01T12:02:00Z'`);
    await sendGeneric(app, key, saleEvent({ occurredAt: '2026-12-01T12:30:00Z' }));
    await run('2026-12-01T12:31:00Z');
    expect(await credit()).toMatchObject({ status: 'credited', reasons: ['answered_call'] });
  });

  it('holdout journeys are never billed (no credit row at all)', async () => {
    await sendGeneric(app, key, abandonedEvent({ sms: true }));
    await run('2026-12-01T10:01:00Z');
    await ownerQuery(`UPDATE recovery_journeys SET is_holdout = true`); // force this customer into the holdout
    await run('2026-12-01T10:30:00Z');
    expect((await ownerQuery('SELECT count(*)::int AS n FROM outbound_messages')).rows[0].n).toBe(
      0,
    );
    await sendGeneric(app, key, saleEvent({ occurredAt: '2026-12-01T11:00:00Z' }));
    await run('2026-12-01T11:01:00Z');
    expect((await ownerQuery('SELECT status FROM recovery_journeys')).rows[0].status).toBe(
      'recovered',
    );
    expect(await credit()).toBeUndefined();
  });

  it('an order after the 72h window is not credited', async () => {
    await contactedJourney();
    await click(await trackedUrl());
    await run('2026-12-04T10:00:00Z'); // journey expires
    await sendGeneric(app, key, saleEvent({ occurredAt: '2026-12-04T11:00:00Z' }));
    await run('2026-12-04T11:01:00Z');
    expect(await credit()).toBeUndefined();
  });

  it('per-tenant fee percentage applies (10%)', async () => {
    await app.inject({
      method: 'PUT',
      url: '/api/v1/settings/billing',
      headers: auth(),
      payload: { feePercent: 10 },
    });
    await contactedJourney();
    await click(await trackedUrl());
    await sendGeneric(
      app,
      key,
      saleEvent({ occurredAt: '2026-12-01T11:00:00Z', amountMinor: 5000 }),
    );
    await run('2026-12-01T11:01:00Z');
    expect(await credit()).toMatchObject({ fee_bps: 1000, fee_minor: '525' });
  });

  it('missing FX rate keeps the credit pending until rates arrive', async () => {
    await ownerQuery('DELETE FROM fx_rates');
    await contactedJourney();
    await click(await trackedUrl());
    await sendGeneric(app, key, saleEvent({ occurredAt: '2026-12-01T11:00:00Z' }));
    await run('2026-12-01T11:01:00Z');
    expect((await credit()).status).toBe('pending');
    await seedFx();
    await run('2026-12-01T11:02:00Z');
    expect((await credit()).status).toBe('credited');
  });

  it('evaluation is idempotent under concurrency: exactly one fee entry', async () => {
    await contactedJourney();
    await click(await trackedUrl());
    await sendGeneric(app, key, saleEvent({ occurredAt: '2026-12-01T11:00:00Z' }));
    await run('2026-12-01T11:00:30Z');
    const { evaluateCredit } = await import('../src/modules/billing/credits.js');
    const { testJourneyDeps } = await import('./helpers.js');
    const id = (await credit()).id;
    await Promise.all(
      [1, 2, 3].map(() =>
        evaluateCredit(
          testDb(),
          queue,
          testJourneyDeps(),
          { tenantId, creditId: id },
          T('2026-12-01T11:01:00Z'),
        ),
      ),
    );
    await run('2026-12-01T11:02:00Z');
    expect(
      (await ownerQuery(`SELECT count(*)::int AS n FROM journal_entries WHERE kind = 'fee'`))
        .rows[0].n,
    ).toBe(1);
  });
});

describe('empty wallet', () => {
  it('pauses NEW contact; a top-up resumes it', async () => {
    await setup(false);
    expect(await wallet()).toMatchObject({ balanceMinor: 0, paused: true });
    await sendGeneric(app, key, abandonedEvent({ sms: true }));
    await run('2026-12-01T10:01:00Z', '2026-12-01T10:30:00Z');
    expect((await ownerQuery('SELECT count(*)::int AS n FROM outbound_messages')).rows[0].n).toBe(
      0,
    );
    expect(
      (
        await ownerQuery(
          `SELECT count(*)::int AS n FROM journey_events WHERE type = 'paused_wallet_empty'`,
        )
      ).rows[0].n,
    ).toBe(1);
    await app.inject({
      method: 'POST',
      url: '/api/v1/billing/topups',
      headers: auth(),
      payload: { amountMajor: 50 },
    });
    await run('2026-12-01T10:45:00Z');
    expect((await ownerQuery('SELECT count(*)::int AS n FROM outbound_messages')).rows[0].n).toBe(
      1,
    );
  });

  it('fees for already-contacted journeys still post, balance goes negative and shows as debt', async () => {
    await setup(50);
    await contactedJourney();
    await click(await trackedUrl());
    await sendGeneric(
      app,
      key,
      saleEvent({ occurredAt: '2026-12-01T11:00:00Z', amountMinor: 100000 }),
    );
    await run('2026-12-01T11:01:00Z');
    const w = await wallet();
    expect(w.balanceMinor).toBe(5000 - 15750); // 1000 EUR -> 1050 USD * 15%
    expect(w).toMatchObject({ debtMinor: 10750, paused: true });
    await app.inject({
      method: 'POST',
      url: '/api/v1/billing/topups',
      headers: auth(),
      payload: { amountMajor: 250 },
    });
    expect(await wallet()).toMatchObject({ balanceMinor: 14250, debtMinor: 0, paused: false });
  });
});

describe('refunds (30 days, proportional)', () => {
  async function creditedOrder() {
    await contactedJourney();
    await click(await trackedUrl());
    await sendGeneric(
      app,
      key,
      saleEvent({ occurredAt: '2026-12-01T11:00:00Z', amountMinor: 5000 }),
    );
    await run('2026-12-01T11:01:00Z');
    return (await ownerQuery('SELECT external_id FROM orders')).rows[0].external_id as string;
  }
  const refund = (orderId: string, id: string, amount: number, at: string) =>
    sendGeneric(app, key, {
      id: `evt_${id}`,
      type: 'refund',
      occurred_at: at,
      data: { order_id: orderId, refund_id: id, currency: 'EUR', amount_minor: amount },
    });

  it('partial then full refund reverse the fee proportionally, never more than charged', async () => {
    const orderId = await creditedOrder();
    await refund(orderId, 'r1', 2500, '2026-12-05T10:00:00Z');
    await run('2026-12-05T10:01:00Z');
    expect(Number((await credit()).reversed_fee_minor)).toBe(394); // 788 * 2500/5000
    expect((await wallet()).balanceMinor).toBe(10000 - 788 + 394);
    await refund(orderId, 'r2', 5000, '2026-12-06T10:00:00Z');
    await run('2026-12-06T10:01:00Z');
    expect(Number((await credit()).reversed_fee_minor)).toBe(788);
    expect((await wallet()).balanceMinor).toBe(10000);
    const rev = (
      await ownerQuery(`SELECT count(*)::int AS n FROM journal_entries WHERE kind = 'fee_reversal'`)
    ).rows[0].n;
    expect(rev).toBe(2);
  });

  it('refunds after 30 days do not reverse; duplicates are idempotent', async () => {
    const orderId = await creditedOrder();
    await refund(orderId, 'late', 5000, '2027-01-05T10:00:00Z');
    await refund(orderId, 'late', 5000, '2027-01-05T10:00:00Z');
    await run('2027-01-05T10:01:00Z');
    expect((await ownerQuery('SELECT outcome FROM refunds')).rows).toEqual([
      { outcome: 'outside_window' },
    ]);
    expect(Number((await credit()).reversed_fee_minor)).toBe(0);
  });

  it('a refund in another currency is converted to the order currency first (ECB)', async () => {
    const orderId = await creditedOrder(); // 50.00 EUR order, fee 788 USD cents
    await sendGeneric(app, key, {
      id: 'evt_rusd',
      type: 'refund',
      occurred_at: '2026-12-05T10:00:00Z',
      data: { order_id: orderId, refund_id: 'rusd', currency: 'USD', amount_minor: 2625 },
    });
    await run('2026-12-05T10:01:00Z');
    // 26.25 USD / 1.05 = 25.00 EUR = half the order -> half the fee
    expect(Number((await credit()).reversed_fee_minor)).toBe(394);
  });

  it('refund on an uncredited order changes nothing', async () => {
    await contactedJourney();
    await sendGeneric(
      app,
      key,
      saleEvent({ occurredAt: '2026-12-01T11:00:00Z', amountMinor: 5000 }),
    );
    await run('2026-12-01T11:01:00Z');
    const orderId = (await ownerQuery('SELECT external_id FROM orders')).rows[0].external_id;
    await refund(orderId, 'r9', 5000, '2026-12-02T10:00:00Z');
    await run('2026-12-02T10:01:00Z');
    expect((await ownerQuery('SELECT outcome FROM refunds')).rows).toEqual([
      { outcome: 'not_credited' },
    ]);
  });
});

describe('ledger + credits API', () => {
  it('lists wallet entries and credited orders for the tenant only', async () => {
    await contactedJourney();
    await click(await trackedUrl());
    await sendGeneric(
      app,
      key,
      saleEvent({ occurredAt: '2026-12-01T11:00:00Z', amountMinor: 5000 }),
    );
    await run('2026-12-01T11:01:00Z');
    const l = await app.inject({ method: 'GET', url: '/api/v1/billing/ledger', headers: auth() });
    expect(
      l
        .json()
        .entries.map((e: { kind: string; walletAmountMinor: number }) => [
          e.kind,
          e.walletAmountMinor,
        ]),
    ).toEqual([
      ['fee', -788],
      ['topup', 10000],
    ]);
    const c = await app.inject({ method: 'GET', url: '/api/v1/billing/credits', headers: auth() });
    expect(c.json().credits[0]).toMatchObject({
      status: 'credited',
      reasons: ['link_click'],
      feeMinor: 788,
      feeCurrency: 'USD',
    });
    const other = await register(app, 'b@b.test', 'Tenant B');
    const o = await app.inject({
      method: 'GET',
      url: '/api/v1/billing/credits',
      headers: { authorization: `Bearer ${other.body.accessToken}` },
    });
    expect(o.json().credits).toHaveLength(0);
  });

  it('billing settings: owner sets fee percent (0-50, 2 decimals)', async () => {
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/v1/settings/billing',
          headers: auth(),
          payload: { feePercent: 12.5 },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({ method: 'GET', url: '/api/v1/settings/billing', headers: auth() })
      ).json(),
    ).toMatchObject({ feePercent: 12.5, billingCurrency: 'USD' });
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/v1/settings/billing',
          headers: auth(),
          payload: { feePercent: 80 },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await ownerQuery(
          `SELECT count(*)::int AS n FROM audit_log WHERE action = 'settings.billing_updated'`,
        )
      ).rows[0].n,
    ).toBe(1);
  });
});

void PHONE;
