import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import { seedPlatform, type SeedResult } from '../src/seed/generator.js';
import {
  ENCRYPTION_KEY,
  makeApp,
  ownerQuery,
  PII_PEPPER,
  register,
  resetDb,
  testDb,
} from './helpers.js';

/** Server-side lists: keyset pages are complete, stable and never cross tenants. */
const NOW = new Date('2026-12-01T18:00:00Z');
let app: FastifyInstance;
let seeded: SeedResult;
let demo: string;
let other: string; // owner of another seeded merchant
let empty: string; // a fresh tenant with no data
let emptyTenantId: string;

async function tokenFor(tenantId: string) {
  const email = `owner-${randomUUID()}@lists.test`;
  await ownerQuery(
    `INSERT INTO users (id, tenant_id, email, password_hash, role) VALUES ($1, $2, $3, $4, 'owner')`,
    [
      randomUUID(),
      tenantId,
      email,
      await argon2.hash('lists-password-1', { type: argon2.argon2id }),
    ],
  );
  const r = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email, password: 'lists-password-1' },
  });
  return r.json().accessToken as string;
}

beforeAll(async () => {
  await resetDb();
  seeded = await seedPlatform(
    testDb(),
    {
      merchants: 3,
      checkouts: 700,
      seed: 11,
      now: NOW,
      piiPepper: PII_PEPPER,
      encryptionKey: ENCRYPTION_KEY,
    },
    'https://app.revenue-os.test',
  );
  app = await makeApp({}, { clock: () => NOW });
  demo = (
    await app.inject({ method: 'POST', url: '/api/v1/auth/demo', payload: { as: 'merchant' } })
  ).json().accessToken;
  other = await tokenFor(
    seeded.merchants.find((m) => m.tenantId !== seeded.demoTenantId)!.tenantId,
  );
  const reg = await register(app);
  empty = reg.body.accessToken;
  emptyTenantId = reg.body.user.tenantId;
}, 180_000);
afterAll(async () => {
  await app.close();
});

const get = async (token: string, url: string) => {
  const r = await app.inject({
    method: 'GET',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
  });
  return { status: r.statusCode, body: r.json() };
};

/** Walk every page forward, then back, asserting no gaps, no duplicates. */
async function walk(token: string, base: string) {
  const sep = base.includes('?') ? '&' : '?';
  const first = await get(token, `${base}${sep}limit=10`);
  expect(first.status).toBe(200);
  const seen: string[] = first.body.items.map((i: { id: string }) => i.id);
  let cur = first.body;
  const pages = [cur];
  while (cur.nextCursor) {
    cur = (await get(token, `${base}${sep}limit=10&cursor=${cur.nextCursor}`)).body;
    pages.push(cur);
    seen.push(...cur.items.map((i: { id: string }) => i.id));
    if (pages.length > 200) throw new Error('runaway');
  }
  expect(new Set(seen).size).toBe(seen.length);
  expect(seen.length).toBe(first.body.total);
  // and back again from the last page
  if (pages.length > 1) {
    const back = (await get(token, `${base}${sep}limit=10&cursor=${cur.prevCursor}`)).body;
    expect(back.items.map((i: { id: string }) => i.id)).toEqual(
      pages[pages.length - 2].items.map((i: { id: string }) => i.id),
    );
  }
  return { seen, first: first.body };
}

describe('GET /journeys (Recovery)', () => {
  it('pages through every journey exactly once, forward and back, with a stable total', async () => {
    const { first } = await walk(demo, '/journeys?range=30d');
    expect(first.total).toBeGreaterThan(30);
    expect(first.counts.all).toBe(first.total);
  });

  it('sorting by cart (ties broken by id) still visits every row once', async () => {
    const { seen } = await walk(demo, '/journeys?range=30d&sort=cart&dir=asc');
    expect(seen.length).toBeGreaterThan(30);
  });

  it('tabs are consistent with their counts and each row carries its stage', async () => {
    const all = (await get(demo, '/journeys?range=30d')).body;
    for (const tab of [
      'in_progress',
      'waiting_closer',
      'recovered',
      'holdout',
      'stopped',
    ] as const) {
      const r = (await get(demo, `/journeys?range=30d&tab=${tab}&limit=50`)).body;
      expect(r.total).toBe(all.counts[tab]);
      for (const j of r.items) expect(j.stage).toBe(tab);
    }
    expect(all.counts.recovered).toBeGreaterThan(0);
    expect(all.counts.holdout).toBeGreaterThan(0);
  });

  it('filters: cart range and search by checkout number', async () => {
    const r = (await get(demo, '/journeys?range=30d&minCartMinor=10000&limit=50')).body;
    for (const j of r.items) expect(j.checkout.totalMinor).toBeGreaterThanOrEqual(10000);
    const one = r.items[0];
    const s = (
      await get(demo, `/journeys?range=30d&q=${encodeURIComponent(one.checkout.externalId)}`)
    ).body;
    expect(s.items.map((j: { id: string }) => j.id)).toContain(one.id);
    expect(s.total).toBeLessThan(r.total + 1);
  });

  it('rejects unknown params, bad page sizes and tampered cursors', async () => {
    expect((await get(demo, '/journeys?limit=1000')).status).toBe(400);
    expect((await get(demo, '/journeys?admin=1')).status).toBe(400);
    expect((await get(demo, '/journeys?cursor=eyJ2Ijp7fX0')).status).toBe(400);
  });

  it('never leaks across tenants: another tenant reusing a cursor sees only its own rows', async () => {
    const mine = (await get(demo, '/journeys?range=30d&limit=10')).body;
    const theirs = (await get(other, `/journeys?range=30d&limit=10&cursor=${mine.nextCursor}`))
      .body;
    const ids = new Set(mine.items.map((j: { id: string }) => j.id));
    for (const j of theirs.items) expect(ids.has(j.id)).toBe(false);
    const own = await ownerQuery(`SELECT id FROM recovery_journeys WHERE tenant_id <> $1`, [
      seeded.demoTenantId,
    ]);
    const foreign = new Set(own.rows.map((r) => r.id));
    for (const j of mine.items) expect(foreign.has(j.id)).toBe(false);
    const none = (await get(empty, `/journeys?range=90d&cursor=${mine.nextCursor}`)).body;
    expect(none.items).toEqual([]);
    expect(none.total).toBe(0);
    expect(Object.values(none.counts).every((n) => n === 0)).toBe(true);
  });
});

describe('GET /journeys/:id (Recovery drawer)', () => {
  it('returns the actual texts sent, replies, and effective consent, never the phone', async () => {
    const r = (await get(demo, '/journeys?range=30d&tab=recovered&limit=50')).body;
    const withText = r.items.find((j: { contacts: { texts: number } }) => j.contacts.texts > 0);
    const d = (await get(demo, `/journeys/${withText.id}`)).body;
    expect(d.messages.length).toBeGreaterThan(0);
    expect(d.messages[0]).toMatchObject({
      direction: 'out',
      body: expect.any(String),
      at: expect.any(String),
    });
    expect(['granted', 'revoked', 'none', 'unknown', 'suppressed']).toContain(d.consent.sms);
    const raw = await ownerQuery(
      `SELECT c.phone_e164 FROM recovery_journeys j JOIN checkouts c ON c.id = j.checkout_id WHERE j.id = $1`,
      [withText.id],
    );
    expect(JSON.stringify(d)).not.toContain(raw.rows[0].phone_e164);
  });

  it('another tenant gets 404 for the same id', async () => {
    const r = (await get(demo, '/journeys?range=30d&limit=10')).body;
    expect((await get(other, `/journeys/${r.items[0].id}`)).status).toBe(404);
  });
});

describe('GET /conversations (inbox: texts and calls in one list)', () => {
  it('pages every conversation once, newest activity first', async () => {
    const { first, seen } = await walk(demo, '/conversations?range=30d');
    expect(seen.length).toBeGreaterThan(10);
    const times = first.items.map((c: { lastAt: string }) => c.lastAt);
    expect([...times].sort().reverse()).toEqual(times);
  });

  it('channel and outcome filters narrow the list', async () => {
    const calls = (await get(demo, '/conversations?range=30d&channel=call&limit=50')).body;
    expect(calls.items.length).toBeGreaterThan(0);
    for (const c of calls.items) expect(c.channels).toContain('call');
    const rec = (await get(demo, '/conversations?range=30d&outcome=talked&limit=50')).body;
    expect(rec.items.length).toBeGreaterThan(0);
    for (const c of rec.items) expect(c.outcome).toBe('talked');
    const all = (await get(demo, '/conversations?range=30d')).body;
    expect(rec.total).toBeLessThan(all.total);
  });

  it('outcomes are only real events (replied, stop, talked, voicemail, no_answer) or none; never "no reply"', async () => {
    const all = (await get(demo, '/conversations?range=90d&limit=50')).body;
    const seen = new Set(all.items.map((c: { outcome: string | null }) => c.outcome));
    for (const o of seen)
      expect([null, 'replied', 'stop', 'talked', 'voicemail', 'no_answer']).toContain(o);
    expect((await get(demo, '/conversations?outcome=no_response')).status).toBe(400);
    // a talked conversation carries the transcript: the shopper's own words, not only ours
    const talked = (await get(demo, '/conversations?range=90d&outcome=talked&limit=10')).body
      .items[0];
    const t = (await get(demo, `/conversations/${talked.id}`)).body;
    const turns = t.entries.flatMap((e: { kind: string; turns?: { speaker: string }[] }) =>
      e.kind === 'call' ? (e.turns ?? []) : [],
    );
    expect(turns.some((x: { speaker: string }) => x.speaker === 'customer')).toBe(true);
    // a replied conversation shows the shopper's text
    const replied = (await get(demo, '/conversations?range=90d&outcome=replied&limit=10')).body
      .items[0];
    if (replied) {
      const r = (await get(demo, `/conversations/${replied.id}`)).body;
      expect(
        r.entries.some(
          (e: { kind: string; direction?: string }) => e.kind === 'sms' && e.direction === 'in',
        ),
      ).toBe(true);
    }
  });

  it('detail merges texts and call transcripts in time order; other tenants get 404', async () => {
    const calls = (await get(demo, '/conversations?range=30d&channel=call&limit=10')).body;
    const d = (await get(demo, `/conversations/${calls.items[0].id}`)).body;
    expect(d.entries.some((e: { kind: string }) => e.kind === 'call')).toBe(true);
    const at = d.entries.map((e: { at: string }) => e.at);
    expect([...at].sort()).toEqual(at);
    expect((await get(other, `/conversations/${calls.items[0].id}`)).status).toBe(404);
    const none = (await get(empty, `/conversations?range=90d&cursor=${calls.nextCursor}`)).body;
    expect(none).toMatchObject({ items: [], total: 0 });
  });
});

describe('GET /human-queue (Closer queue)', () => {
  it('pages the open queue, open windows first, and sorts by cart', async () => {
    const r = (await get(demo, '/human-queue?limit=50')).body;
    expect(r.total).toBe(r.items.length);
    const open = r.items.map((t: { windowOpen: boolean }) => t.windowOpen);
    expect(open).toEqual([...open].sort((a: boolean, b: boolean) => Number(b) - Number(a)));
    const byCart = (await get(demo, '/human-queue?limit=50&sort=cart&dir=desc')).body.items;
    const carts = byCart.map((t: { totalMinor: number }) => t.totalMinor);
    // within each open/closed group, cart descends
    for (const g of [true, false]) {
      const c = byCart
        .filter((t: { windowOpen: boolean }) => t.windowOpen === g)
        .map((t: { totalMinor: number }) => t.totalMinor);
      expect(c).toEqual([...c].sort((a: number, b: number) => b - a));
    }
    expect(carts.length).toBe(r.total);
    expect(JSON.stringify(r)).not.toMatch(/\+1\d{10}/);
  });
  it('is tenant-scoped', async () => {
    expect((await get(empty, '/human-queue')).body).toMatchObject({ items: [], total: 0 });
  });
});

describe('GET /billing/ledger and /billing/credits (Wallet)', () => {
  it('pages the ledger with a running balance that ends at the wallet balance', async () => {
    const { seen, first } = await walk(demo, '/billing/ledger');
    expect(seen.length).toBeGreaterThan(5);
    const wallet = (await get(demo, '/billing/wallet')).body;
    expect(first.items[0].balanceAfterMinor).toBe(wallet.balanceMinor);
    // newest first: each row's balance = next (older) row's balance + this row's amount
    for (let i = 0; i < first.items.length - 1; i++)
      expect(first.items[i].balanceAfterMinor).toBe(
        first.items[i + 1].balanceAfterMinor + first.items[i].walletAmountMinor,
      );
  });
  it('filters by kind without changing balances', async () => {
    const all = (await get(demo, '/billing/ledger?limit=50')).body.items;
    const fees = (await get(demo, '/billing/ledger?kind=fee&limit=50')).body.items;
    expect(fees.every((e: { kind: string }) => e.kind === 'fee')).toBe(true);
    const f = fees[0];
    const same = all.find((e: { id: string }) => e.id === f.id);
    if (same) expect(same.balanceAfterMinor).toBe(f.balanceAfterMinor);
    expect(f.orderExternalId).toEqual(expect.any(String));
  });
  it('pages credits and filters by status; other tenants see none of them', async () => {
    const { first } = await walk(demo, '/billing/credits?status=credited');
    expect(first.items.every((c: { status: string }) => c.status === 'credited')).toBe(true);
    expect((await get(empty, `/billing/credits?cursor=${first.nextCursor}`)).body).toMatchObject({
      items: [],
      total: 0,
    });
    // a fresh tenant only sees its own simulated starting top-up
    const theirs = (await get(empty, '/billing/ledger')).body;
    const owners = await ownerQuery(
      `SELECT DISTINCT tenant_id FROM journal_entries WHERE id = ANY($1::uuid[])`,
      [theirs.items.map((e: { id: string }) => e.id)],
    );
    expect(owners.rows).toEqual([{ tenant_id: emptyTenantId }]);
    expect(theirs.total).toBe(theirs.items.length);
  });
});

describe('GET /ingestion/events (Integrations)', () => {
  it('pages events, filters failed, and reports counts', async () => {
    const r = (await get(demo, '/ingestion/events?status=failed')).body;
    expect(r.items.length).toBeGreaterThan(0);
    expect(r.counts.failed).toBe(r.total);
    for (const e of r.items) expect(e.status).toBe('failed');
    expect((await get(empty, '/ingestion/events')).body).toMatchObject({ items: [], total: 0 });
  });
});

describe('GET /platform/merchants (operator)', () => {
  let ops: string;
  beforeAll(async () => {
    ops = (
      await app.inject({ method: 'POST', url: '/api/v1/auth/demo', payload: { as: 'operator' } })
    ).json().accessToken;
  });
  it('searches, sorts and pages merchants; totals cover all of them; one audit row per view', async () => {
    const before = (
      await ownerQuery(
        `SELECT count(*)::int n FROM audit_log WHERE action = 'platform.merchants.overview'`,
      )
    ).rows[0].n;
    const p1 = (
      await get(ops, '/platform/merchants?reason=weekly%20review&limit=10&sort=name&dir=asc')
    ).body;
    expect(p1.totals.merchants).toBe(p1.total);
    const names = p1.items.map((m: { name: string }) => m.name);
    expect(names).toEqual([...names].sort((a: string, b: string) => a.localeCompare(b)));
    const q = p1.items[0].name.slice(0, 4);
    const s = (
      await get(ops, `/platform/merchants?reason=weekly%20review&q=${encodeURIComponent(q)}`)
    ).body;
    expect(
      s.items.every((m: { name: string }) => m.name.toLowerCase().includes(q.toLowerCase())),
    ).toBe(true);
    const after = (
      await ownerQuery(
        `SELECT count(*)::int n FROM audit_log WHERE action = 'platform.merchants.overview'`,
      )
    ).rows[0].n;
    expect(after - before).toBe(2);
  });
  it('still requires a reason and the operator role', async () => {
    expect((await get(ops, '/platform/merchants')).status).toBe(400);
    expect((await get(demo, '/platform/merchants?reason=weekly%20review')).status).toBe(403);
  });
});

describe('GET /overview (redesign)', () => {
  it('lift is always the last 30 days, whatever the range (review item 4)', async () => {
    const lifts = await Promise.all(
      ['today', '7d', '30d', '90d'].map(
        async (r) => (await get(demo, `/overview?range=${r}`)).body.lift,
      ),
    );
    for (const l of lifts) expect(l).toEqual(lifts[0]);
  });
  it('validates against the shared contract and honours the range', async () => {
    const { OverviewResponse } = await import('@revenue-os/shared');
    const w = (await get(demo, '/overview?range=7d')).body;
    expect(() => OverviewResponse.parse(w)).not.toThrow();
    const m = (await get(demo, '/overview?range=30d')).body;
    expect(m.kpis.revenue.value).toBeGreaterThanOrEqual(w.kpis.revenue.value);
    expect(w.kpis.revenue.value).toBe(w.recoveredThisWeekMinor);
    expect(w.kpis.revenue.prev).toBe(w.recoveredPrevWeekMinor);
    expect((await get(demo, '/overview?range=1y')).status).toBe(400);
  });

  it('daily: 30 days, the last 3 flagged maturing, 7-day average from day 7', async () => {
    const o = (await get(demo, '/overview')).body;
    expect(o.daily).toHaveLength(31);
    expect(o.daily.slice(-3).every((d: { maturing: boolean }) => d.maturing)).toBe(true);
    expect(o.daily.slice(0, -3).some((d: { maturing: boolean }) => d.maturing)).toBe(false);
    expect(o.daily[5].avg7Minor).toBeNull();
    const avg = Math.round(
      o.daily
        .slice(0, 7)
        .reduce((s: number, d: { recoveredMinor: number }) => s + d.recoveredMinor, 0) / 7,
    );
    expect(o.daily[6].avg7Minor).toBe(avg);
  });

  it('channels are exclusive and add up to recovered orders in the range; funnel narrows', async () => {
    const o = (await get(demo, '/overview?range=30d')).body;
    const orders = o.channels.reduce((s: number, c: { orders: number }) => s + c.orders, 0);
    expect(orders).toBe(o.kpis.orders.value);
    const f = o.funnel;
    expect(f.reached).toBeLessThanOrEqual(f.journeys);
    expect(f.engaged).toBeLessThanOrEqual(f.reached);
  });

  it('needs attention lists real items (seeded failed webhooks, waiting closers) and activity has no PII', async () => {
    const o = (await get(demo, '/overview')).body;
    const kinds = o.attention.map((a: { kind: string }) => a.kind);
    expect(kinds).toContain('failed_webhooks');
    expect(kinds).toContain('closers');
    expect(o.activity.length).toBeGreaterThan(0);
    expect(JSON.stringify(o.activity)).not.toMatch(/\+\d{8,}|@/);
  });
});

describe('seeded failed webhooks (Needs attention → Replay)', () => {
  it('explain their cause and process cleanly on replay without changing the checkout', async () => {
    const { processEvent } = await import('../src/modules/ingestion/processor.js');
    const failed = (await get(demo, '/ingestion/events?status=failed')).body.items;
    expect(failed[0].lastError).toMatch(/timed out.*safe to replay/);
    const before = await ownerQuery(
      `SELECT c.total_minor, c.source_updated_at FROM webhook_events e
         JOIN checkouts c ON c.tenant_id = e.tenant_id AND c.external_id = coalesce(e.payload->>'id', e.payload->'data'->>'checkout_id')
       WHERE e.id = $1`,
      [failed[0].id],
    );
    expect(before.rows).toHaveLength(1);
    const r = await app.inject({
      method: 'POST',
      url: `/api/v1/ingestion/events/${failed[0].id}/replay`,
      headers: { authorization: `Bearer ${demo}` },
    });
    expect(r.statusCode).toBe(202);
    await processEvent(testDb(), { eventId: failed[0].id, tenantId: seeded.demoTenantId }, NOW);
    const ev = (
      await ownerQuery(`SELECT status, last_error FROM webhook_events WHERE id = $1`, [
        failed[0].id,
      ])
    ).rows[0];
    expect(ev).toEqual({ status: 'processed', last_error: null });
    const after = await ownerQuery(
      `SELECT c.total_minor, c.source_updated_at FROM webhook_events e
         JOIN checkouts c ON c.tenant_id = e.tenant_id AND c.external_id = coalesce(e.payload->>'id', e.payload->'data'->>'checkout_id')
       WHERE e.id = $1`,
      [failed[0].id],
    );
    expect(after.rows).toEqual(before.rows);
  });
});

describe('GET /reports/incrementality/series (one request for the lift chart)', () => {
  it('returns N weekly rolling-30-day points, oldest first, each equal to the single report', async () => {
    const r = await get(demo, '/reports/incrementality/series?weeks=4');
    expect(r.status).toBe(200);
    expect(r.body.points).toHaveLength(4);
    const tos = r.body.points.map((p: { to: string }) => p.to);
    expect([...tos].sort()).toEqual(tos);
    const last = r.body.points[3];
    const from = new Date(Date.parse(last.to) - 30 * 86_400_000).toISOString().slice(0, 10);
    const single = (await get(demo, `/reports/incrementality?from=${from}&to=${last.to}`)).body;
    expect(last.lift).toBe(single.lift.absolute);
    expect((await get(demo, '/reports/incrementality/series?weeks=99')).status).toBe(400);
    expect((await get(demo, '/reports/incrementality/series?x=1')).status).toBe(400);
  });
});
