import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { holdoutBucket } from '../src/modules/journeys/holdout.js';
import { handleInbound } from '../src/modules/messaging/inbound.js';
import { abandonedEvent, createKey, PHONE, saleEvent, sendGeneric } from './fixtures/generic.js';
import {
  makeApp,
  ownerQuery,
  RecordingQueue,
  register,
  resetDb,
  runJourneys,
  testDb,
  testJourneyDeps,
} from './helpers.js';

const CLOCK = new Date('2026-12-01T10:05:00Z');
let app: FastifyInstance;
let queue: RecordingQueue;
let token: string;
let tenantId: string;
let key: { keyId: string; secret: string };

const T = (iso: string) => new Date(iso);
const auth = () => ({ authorization: `Bearer ${token}` });

beforeAll(async () => {
  queue = new RecordingQueue();
  // Frozen clock for the HTTP routes (fast-forward, simulator): 11:05 in Berlin.
  app = await makeApp({}, { queue, clock: () => CLOCK });
});
afterAll(async () => {
  await app.close();
});

async function settings(body: Record<string, unknown>) {
  const res = await app.inject({
    method: 'PUT',
    url: '/api/v1/settings/journey',
    headers: auth(),
    payload: body,
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

beforeEach(async () => {
  await resetDb();
  queue.jobs = [];
  const r = await register(app);
  token = r.body.accessToken;
  tenantId = r.body.user.tenantId;
  key = await createKey(app, token);
  await settings({ holdoutPercent: 0 });
});

const ingest = async (event: unknown, now: Date) => {
  const res = await sendGeneric(app, key, event);
  expect(res.statusCode, res.body).toBeLessThan(300);
  await runJourneys(queue, now);
};
/** Run the scheduler at each instant, like the per-minute ticker would. */
const runAt = async (...isos: string[]) => {
  for (const i of isos) await runJourneys(queue, T(i));
};
const SMS1 = '2026-12-01T10:30:00Z';
const CALL = '2026-12-01T12:00:00Z';
const SMS2 = '2026-12-02T10:00:00Z';
const journey = async () => (await ownerQuery('SELECT * FROM recovery_journeys')).rows[0];
const messages = async () =>
  (await ownerQuery('SELECT * FROM outbound_messages ORDER BY created_at')).rows;
const events = async () =>
  (await ownerQuery('SELECT type, detail FROM journey_events ORDER BY id')).rows;
const calls = async () => (await ownerQuery('SELECT * FROM call_tasks')).rows;

describe('settings', () => {
  it('GET returns defaults merged with overrides; PUT validates ordering', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/settings/journey',
      headers: auth(),
    });
    expect(res.json()).toMatchObject({
      sms1DelayMin: 30,
      voiceDelayMin: 120,
      sms2DelayMin: 1440,
      journeyTtlMin: 4320,
      holdoutPercent: 0,
    });
    const bad = await app.inject({
      method: 'PUT',
      url: '/api/v1/settings/journey',
      headers: auth(),
      payload: { voiceDelayMin: 10 },
    });
    expect(bad.statusCode).toBe(400);
    expect(
      (await app.inject({ method: 'PUT', url: '/api/v1/settings/journey', payload: {} }))
        .statusCode,
    ).toBe(401);
  });
});

describe('default journey: 30m SMS1 -> 2h call -> 24h SMS2 -> 72h expiry', () => {
  it('runs the whole flow on time for a consenting customer', async () => {
    await ingest(abandonedEvent({ sms: true, voice: true }), T('2026-12-01T10:01:00Z'));
    let j = await journey();
    expect(j).toMatchObject({ status: 'scheduled', next_step: 'start', is_holdout: false });
    expect(j.next_step_at.toISOString()).toBe('2026-12-01T10:30:00.000Z');

    await runJourneys(queue, T('2026-12-01T10:29:00Z'));
    expect(await messages()).toHaveLength(0);

    await runJourneys(queue, T('2026-12-01T10:30:00Z'));
    let msgs = await messages();
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({
      step: 'sms1',
      to_e164: PHONE,
      provider: 'simulated',
      status: 'delivered',
    });
    expect(msgs[0].body).toMatch(/\/r\/[A-Za-z0-9]{12}/); // tracked link, never the raw URL
    expect(msgs[0].body).not.toContain('shop.example');
    expect(msgs[0].body).toContain('Reply STOP to opt out');
    j = await journey();
    expect(j).toMatchObject({ status: 'active', next_step: 'voice' });
    expect(j.next_step_at.toISOString()).toBe('2026-12-01T12:00:00.000Z');

    await runJourneys(queue, T('2026-12-01T12:00:00Z'));
    expect(await calls()).toEqual([
      expect.objectContaining({ target: 'ai', status: 'pending', to_e164: PHONE }),
    ]);

    await runJourneys(queue, T('2026-12-02T10:00:00Z'));
    msgs = await messages();
    expect(msgs).toHaveLength(2);
    const code = (await ownerQuery('SELECT * FROM discount_codes')).rows[0];
    expect(code).toMatchObject({ percent: 10, status: 'issued', provider: 'local' });
    expect(code.code).toMatch(/^BACK10-[A-Z0-9]{6}$/);
    expect(msgs[1].body).toContain(code.code);
    expect(code.expires_at.toISOString()).toBe('2026-12-04T10:00:00.000Z');

    await runJourneys(queue, T('2026-12-04T10:00:00Z'));
    expect(await journey()).toMatchObject({ status: 'expired', next_step: null });
    expect((await ownerQuery('SELECT status FROM discount_codes')).rows[0].status).toBe('expired');
    expect((await events()).map((e) => e.type)).toEqual([
      'created',
      'started',
      'sms_queued',
      'sms_sent',
      'call_routed',
      // the dialer missed its window in this test (no tick between 12:00 and next day):
      // it never stacks a call on top of SMS 2, it waits the 30 min gap
      'discount_issued',
      'sms_queued',
      'call_deferred_gap',
      'sms_sent',
      'expired',
    ]);
  });

  it('a step runs exactly once even if ticked repeatedly / concurrently', async () => {
    await ingest(abandonedEvent({ sms: true }), T('2026-12-01T10:01:00Z'));
    await Promise.all([
      runJourneys(queue, T('2026-12-01T10:30:00Z')),
      runJourneys(queue, T('2026-12-01T10:30:00Z')),
    ]);
    await runJourneys(queue, T('2026-12-01T10:31:00Z'));
    expect((await messages()).filter((m) => m.step === 'sms1')).toHaveLength(1);
  });

  it('a late ticker catches up one step at a time (never SMS + call together)', async () => {
    await ingest(abandonedEvent({ sms: true, voice: true }), T('2026-12-01T10:01:00Z'));
    await runJourneys(queue, T('2026-12-01T12:00:00Z')); // first tick after an outage
    expect(await messages()).toHaveLength(1);
    expect(await calls()).toHaveLength(0);
    expect((await journey()).next_step_at.toISOString()).toBe('2026-12-01T12:30:00.000Z');
  });

  it('respects per-tenant settings', async () => {
    await settings({ sms1DelayMin: 60, discountPercent: 15 });
    await ingest(abandonedEvent({ sms: true }), T('2026-12-01T10:01:00Z'));
    expect((await journey()).next_step_at.toISOString()).toBe('2026-12-01T11:00:00.000Z');
    await runAt('2026-12-01T11:00:00Z', '2026-12-01T12:00:00Z', SMS2);
    expect((await ownerQuery('SELECT code FROM discount_codes')).rows[0].code).toMatch(/^BACK15-/);
  });

  it('does not start a journey for a checkout already past its attribution window', async () => {
    await ingest(
      abandonedEvent({ sms: true, occurredAt: '2026-11-20T10:00:00Z' }),
      T('2026-12-01T10:00:00Z'),
    );
    expect(await journey()).toBeUndefined();
  });
});

describe('consent gating (explicit, per channel)', () => {
  it('no SMS consent: SMS steps skipped, journey still tracked', async () => {
    await ingest(abandonedEvent({ sms: null, voice: true }), T('2026-12-01T10:01:00Z'));
    await runAt(SMS1, CALL);
    expect(await messages()).toHaveLength(0);
    expect(await calls()).toHaveLength(1);
    expect((await events()).find((e) => e.type === 'step_skipped')?.detail).toMatchObject({
      step: 'sms1',
      reason: 'no_sms_consent',
    });
  });

  it('no voice consent: no call is created', async () => {
    await ingest(abandonedEvent({ sms: true, voice: false }), T('2026-12-01T10:01:00Z'));
    await runAt(SMS1, CALL);
    expect(await calls()).toHaveLength(0);
    expect(
      (await events()).some(
        (e) => e.type === 'step_skipped' && e.detail.reason === 'no_voice_consent',
      ),
    ).toBe(true);
  });

  it('consent revoked after queueing: the send-time re-check cancels the message', async () => {
    await ingest(abandonedEvent({ sms: true }), T('2026-12-01T10:01:00Z'));
    const deps = testJourneyDeps();
    // run only the advance, keep the send job queued
    const { tickJourneys, advanceJourney } = await import('../src/modules/journeys/engine.js');
    await tickJourneys(testDb(), queue, T('2026-12-01T10:30:00Z'));
    const adv = queue.jobs.shift()!;
    await advanceJourney(testDb(), queue, deps, adv.data as never, T('2026-12-01T10:30:00Z'));
    expect((await messages())[0].status).toBe('queued');
    await ownerQuery(
      `INSERT INTO consent_events (tenant_id, phone_e164, channel, action, source, occurred_at) VALUES ($1, $2, 'sms', 'revoked', 'manual', '2026-12-01T10:30:30Z')`,
      [tenantId, PHONE],
    );
    await runJourneys(queue, T('2026-12-01T10:31:00Z'));
    expect((await messages())[0]).toMatchObject({ status: 'cancelled', error: 'no_sms_consent' });
  });

  it('ledger: an older grant never overrides a newer revocation; a newer grant does', async () => {
    await ingest(
      abandonedEvent({ sms: true, consentAt: '2026-12-01T09:00:00Z' }),
      T('2026-12-01T10:01:00Z'),
    );
    await handleInbound(
      testDb(),
      queue,
      testJourneyDeps(),
      {
        tenantIds: [tenantId],
        provider: 'simulated',
        providerMessageId: 'in1',
        from: PHONE,
        body: 'STOP',
      },
      T('2026-12-01T10:05:00Z'),
    );
    const state = async () =>
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/consent?phone=${encodeURIComponent(PHONE)}`,
          headers: auth(),
        })
      ).json();
    expect(await state()).toMatchObject({ sms: 'revoked', voice: 'revoked' });
    // replayed checkout webhook with the OLD consent timestamp
    await ingest(
      abandonedEvent({ checkoutId: 'chk_2', sms: true, consentAt: '2026-12-01T09:00:00Z' }),
      T('2026-12-01T10:06:00Z'),
    );
    expect((await state()).sms).toBe('revoked');
    // genuinely new consent collected later
    await ingest(
      abandonedEvent({ checkoutId: 'chk_3', sms: true, consentAt: '2026-12-01T11:00:00Z' }),
      T('2026-12-01T11:01:00Z'),
    );
    expect((await state()).sms).toBe('granted');
    expect((await state()).voice).toBe('revoked');
  });

  it('manual consent is audited and append-only', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/consent',
      headers: auth(),
      payload: {
        phone: PHONE,
        channel: 'voice',
        action: 'granted',
        note: 'recorded verbal consent, call 2026-12-01',
      },
    });
    expect(res.statusCode).toBe(201);
    expect(
      (await ownerQuery(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'consent.manual'`))
        .rows[0].n,
    ).toBe(1);
    await expect(ownerQuery(`UPDATE consent_events SET action = 'revoked'`)).rejects.toThrow(
      /append-only/,
    );
  });
});

describe('quiet hours (09:00-21:00 customer local)', () => {
  it('defers SMS1 due at 21:15 Berlin to 09:00 next morning', async () => {
    await ingest(
      abandonedEvent({ sms: true, occurredAt: '2026-12-01T19:45:00Z' }),
      T('2026-12-01T19:46:00Z'),
    );
    await runJourneys(queue, T('2026-12-01T20:15:00Z'));
    expect(await messages()).toHaveLength(0);
    const j = await journey();
    expect(j.next_step).toBe('sms1');
    expect(j.next_step_at.toISOString()).toBe('2026-12-02T08:00:00.000Z');
    expect((await events()).some((e) => e.type === 'deferred_quiet_hours')).toBe(true);
    await runJourneys(queue, T('2026-12-02T08:00:00Z'));
    expect(await messages()).toHaveLength(1);
    // the following step keeps a minimum gap of 30 min
    expect((await journey()).next_step_at.toISOString()).toBe('2026-12-02T08:30:00.000Z');
  });

  it('a send job that wakes up outside the window is rescheduled to the next morning', async () => {
    await ingest(abandonedEvent({ sms: true }), T('2026-12-01T10:01:00Z'));
    const { tickJourneys, advanceJourney } = await import('../src/modules/journeys/engine.js');
    await tickJourneys(testDb(), queue, T('2026-12-01T10:30:00Z'));
    await advanceJourney(
      testDb(),
      queue,
      testJourneyDeps(),
      queue.jobs.shift()!.data as never,
      T('2026-12-01T10:30:00Z'),
    );
    await runJourneys(queue, T('2026-12-01T20:30:00Z')); // send job delayed into the night
    const m = (await messages())[0];
    expect(m.status).toBe('queued');
    expect(m.send_after.toISOString()).toBe('2026-12-02T08:00:00.000Z');
  });

  it('unknown timezone (no phone country, no address) -> no contact', async () => {
    const ev = abandonedEvent({ sms: true, phone: '+999123456789' }) as ReturnType<
      typeof abandonedEvent
    >;
    (ev.data.customer as Record<string, unknown>).country_code = undefined;
    delete (ev.data.customer as Record<string, unknown>).country_code;
    await ingest(ev, T('2026-12-01T10:01:00Z'));
    await runJourneys(queue, T('2026-12-01T10:30:00Z'));
    expect(await messages()).toHaveLength(0);
  });
});

describe('human routing', () => {
  it('cart above the tenant threshold goes to the human queue', async () => {
    await settings({ humanThresholdMinor: 10000 });
    await ingest(
      abandonedEvent({ sms: true, voice: true, amountMinor: 25000 }),
      T('2026-12-01T10:01:00Z'),
    );
    await runAt(SMS1, CALL);
    expect(await calls()).toEqual([
      expect.objectContaining({ target: 'human', reason: 'cart_above_threshold' }),
    ]);
    const q = await app.inject({ method: 'GET', url: '/api/v1/human-queue', headers: auth() });
    expect(q.json().items).toHaveLength(1);
    expect(q.json().items[0].phoneMasked).toBe('+49*******678');
  });

  it('customer asking for a person routes the call to a human', async () => {
    await ingest(abandonedEvent({ sms: true, voice: true }), T('2026-12-01T10:01:00Z'));
    await runJourneys(queue, T('2026-12-01T10:30:00Z'));
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/simulator/inbound',
      headers: auth(),
      payload: { phone: PHONE, body: 'can I talk to a real person?' },
    });
    expect(res.statusCode).toBe(202);
    await runJourneys(queue, T('2026-12-01T12:00:00Z'));
    expect(await calls()).toEqual([
      expect.objectContaining({ target: 'human', reason: 'customer_request' }),
    ]);
  });

  it('the simulator can reply by journey: the server resolves the phone (STOP opts out), unknown journeys are 404', async () => {
    await ingest(abandonedEvent({ sms: true }), T('2026-12-01T10:01:00Z'));
    const j = await journey();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/simulator/inbound',
      headers: auth(),
      payload: { journeyId: j.id, body: 'STOP' },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json().reply).toMatch(/unsubscribed/i);
    expect((await journey()).status).toBe('opted_out');
    const missing = await app.inject({
      method: 'POST',
      url: '/api/v1/simulator/inbound',
      headers: auth(),
      payload: { journeyId: '00000000-0000-4000-8000-000000000000', body: 'hi' },
    });
    expect(missing.statusCode).toBe(404);
    const both = await app.inject({
      method: 'POST',
      url: '/api/v1/simulator/inbound',
      headers: auth(),
      payload: { journeyId: j.id, phone: PHONE, body: 'hi' },
    });
    expect(both.statusCode).toBe(400);
  });

  it('a human request after the AI call was queued retargets it', async () => {
    await ingest(abandonedEvent({ sms: true, voice: true }), T('2026-12-01T10:01:00Z'));
    await runAt(SMS1, CALL);
    await handleInbound(
      testDb(),
      queue,
      testJourneyDeps(),
      {
        tenantIds: [tenantId],
        provider: 'simulated',
        providerMessageId: 'x1',
        from: PHONE,
        body: 'agent please',
      },
      T('2026-12-01T12:05:00Z'),
    );
    expect(await calls()).toEqual([
      expect.objectContaining({ target: 'human', reason: 'customer_request' }),
    ]);
  });
});

describe('outcomes', () => {
  it('a sale after SMS1 recovers the journey and cancels the pending call and later SMS', async () => {
    await ingest(abandonedEvent({ sms: true, voice: true }), T('2026-12-01T10:01:00Z'));
    await runAt(SMS1, CALL);
    await ingest(saleEvent({ occurredAt: '2026-12-01T12:30:00Z' }), T('2026-12-01T12:31:00Z'));
    const j = await journey();
    expect(j.status).toBe('recovered');
    expect(j.recovered_order_id).toBeTruthy();
    expect((await calls())[0].status).toBe('cancelled');
    await runJourneys(queue, T('2026-12-02T10:00:00Z'));
    expect(await messages()).toHaveLength(1);
  });

  it('a purchase before the first step cancels (not a recovery)', async () => {
    await ingest(abandonedEvent({ sms: true }), T('2026-12-01T10:01:00Z'));
    await ingest(saleEvent({ occurredAt: '2026-12-01T10:10:00Z' }), T('2026-12-01T10:11:00Z'));
    expect((await journey()).status).toBe('cancelled');
    await runJourneys(queue, T('2026-12-01T10:30:00Z'));
    expect(await messages()).toHaveLength(0);
  });

  it('the SMS2 discount code is single-use: a sale with it marks it redeemed', async () => {
    await ingest(abandonedEvent({ sms: true }), T('2026-12-01T10:01:00Z'));
    await runAt(SMS1, CALL, SMS2);
    const code = (await ownerQuery('SELECT code FROM discount_codes')).rows[0].code;
    await ingest(
      saleEvent({ occurredAt: '2026-12-02T11:00:00Z', discountCode: code }),
      T('2026-12-02T11:01:00Z'),
    );
    expect(
      (await ownerQuery('SELECT status, redeemed_order_id FROM discount_codes')).rows[0],
    ).toMatchObject({
      status: 'redeemed',
      redeemed_order_id: expect.any(String),
    });
    expect((await journey()).status).toBe('recovered');
  });
});

describe('opt-out keywords', () => {
  it('STOP revokes SMS + voice, ends active journeys, confirms once', async () => {
    await ingest(abandonedEvent({ sms: true, voice: true }), T('2026-12-01T10:01:00Z'));
    await runJourneys(queue, T('2026-12-01T10:30:00Z'));
    const reply = await handleInbound(
      testDb(),
      queue,
      testJourneyDeps(),
      {
        tenantIds: [tenantId],
        provider: 'simulated',
        providerMessageId: 'in-stop',
        from: PHONE,
        body: 'Stop',
      },
      T('2026-12-01T10:40:00Z'),
    );
    expect(reply).toMatch(/unsubscribed/i);
    expect((await journey()).status).toBe('opted_out');
    await runJourneys(queue, T('2026-12-02T10:00:00Z'));
    expect((await messages()).filter((m) => m.journey_id)).toHaveLength(1);
    expect(await calls()).toHaveLength(0);
    const ledger = (
      await ownerQuery(
        `SELECT channel, action, source FROM consent_events WHERE source = 'keyword' ORDER BY channel`,
      )
    ).rows;
    expect(ledger).toEqual([
      { channel: 'sms', action: 'revoked', source: 'keyword' },
      { channel: 'voice', action: 'revoked', source: 'keyword' },
    ]);
  });

  it('replayed inbound (same provider id) is processed once', async () => {
    await ingest(abandonedEvent({ sms: true }), T('2026-12-01T10:01:00Z'));
    const msg = {
      tenantIds: [tenantId],
      provider: 'simulated' as const,
      providerMessageId: 'dup',
      from: PHONE,
      body: 'STOP',
    };
    await handleInbound(testDb(), queue, testJourneyDeps(), msg, T('2026-12-01T10:40:00Z'));
    await handleInbound(testDb(), queue, testJourneyDeps(), msg, T('2026-12-01T10:41:00Z'));
    expect((await ownerQuery(`SELECT count(*)::int AS n FROM inbound_messages`)).rows[0].n).toBe(1);
    expect(
      (await ownerQuery(`SELECT count(*)::int AS n FROM consent_events WHERE source = 'keyword'`))
        .rows[0].n,
    ).toBe(2);
  });

  it('START re-grants SMS only; HELP answers with store name and opt-out info', async () => {
    await ingest(abandonedEvent({ sms: true }), T('2026-12-01T10:01:00Z'));
    const base = { tenantIds: [tenantId], provider: 'simulated' as const, from: PHONE };
    await handleInbound(
      testDb(),
      queue,
      testJourneyDeps(),
      { ...base, providerMessageId: 'a', body: 'STOP' },
      T('2026-12-01T10:40:00Z'),
    );
    const start = await handleInbound(
      testDb(),
      queue,
      testJourneyDeps(),
      { ...base, providerMessageId: 'b', body: 'START' },
      T('2026-12-01T10:41:00Z'),
    );
    expect(start).toMatch(/resubscribed/i);
    const help = await handleInbound(
      testDb(),
      queue,
      testJourneyDeps(),
      { ...base, providerMessageId: 'c', body: 'HELP' },
      T('2026-12-01T10:42:00Z'),
    );
    expect(help).toContain('Acme Store');
    expect(help).toMatch(/STOP/);
    const c = await app.inject({
      method: 'GET',
      url: `/api/v1/consent?phone=${encodeURIComponent(PHONE)}`,
      headers: auth(),
    });
    expect(c.json()).toMatchObject({ sms: 'granted', voice: 'revoked' });
  });
});

describe('holdout (10% default, deterministic per tenant+customer)', () => {
  it('holdout journeys get no messages but are tracked to recovery', async () => {
    await settings({ holdoutPercent: 50 });
    // find a customer id that lands in the holdout for this tenant
    let cid = '';
    for (let i = 0; !cid; i++)
      if (holdoutBucket(tenantId, `generic:cust_h${i}`) < 50) cid = `cust_h${i}`;
    await ingest(
      abandonedEvent({ sms: true, voice: true, customerId: cid }),
      T('2026-12-01T10:01:00Z'),
    );
    const j0 = await journey();
    expect(j0).toMatchObject({
      is_holdout: true,
      holdout_bucket: holdoutBucket(tenantId, `generic:${cid}`),
    });
    await runJourneys(queue, T('2026-12-02T10:00:00Z'));
    expect(await messages()).toHaveLength(0);
    expect(await calls()).toHaveLength(0);
    expect((await journey()).status).toBe('holdout');
  });

  it('assignment is stable: same customer, new checkout, same group', async () => {
    await settings({ holdoutPercent: 50 });
    // same customer id, different phone (the same phone would be merged into one journey)
    await ingest(abandonedEvent({ sms: true, checkoutId: 'a1' }), T('2026-12-01T10:01:00Z'));
    await ingest(
      abandonedEvent({ sms: true, checkoutId: 'a2', phone: '+4915112345679' }),
      T('2026-12-01T10:02:00Z'),
    );
    const rows = (await ownerQuery('SELECT is_holdout, holdout_bucket FROM recovery_journeys'))
      .rows;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(rows[1]);
  });

  it('a holdout journey is marked recovered when the customer buys anyway', async () => {
    await settings({ holdoutPercent: 50 });
    for (let i = 0; i < 30; i++) {
      await ingest(
        abandonedEvent({
          sms: true,
          checkoutId: `h${i}`,
          customerId: `c${i}`,
          phone: `+49151123456${String(i).padStart(2, '0')}`,
        }),
        T('2026-12-01T10:01:00Z'),
      );
    }
    await runJourneys(queue, T('2026-12-01T10:30:00Z'));
    const hold = (
      await ownerQuery(
        `SELECT j.id, c.external_id FROM recovery_journeys j JOIN checkouts c ON c.id = j.checkout_id WHERE j.is_holdout`,
      )
    ).rows;
    expect(hold.length).toBeGreaterThan(3);
    expect(hold.length).toBeLessThan(27);
    const holdMsgs = await ownerQuery(
      `SELECT count(*)::int AS n FROM outbound_messages m JOIN recovery_journeys j ON j.id = m.journey_id WHERE j.is_holdout`,
    );
    expect(holdMsgs.rows[0].n).toBe(0);
    await ingest(
      saleEvent({ checkoutId: hold[0].external_id, occurredAt: '2026-12-01T11:00:00Z' }),
      T('2026-12-01T11:01:00Z'),
    );
    expect(
      (await ownerQuery(`SELECT status FROM recovery_journeys WHERE id = $1`, [hold[0].id])).rows[0]
        .status,
    ).toBe('recovered');
  });
});

describe('journeys API, live stream, simulator', () => {
  it('lists journeys with masked phone; detail has the timeline; other tenants get 404', async () => {
    await ingest(abandonedEvent({ sms: true }), T('2026-12-01T10:01:00Z'));
    await runJourneys(queue, T('2026-12-01T10:30:00Z'));
    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/journeys?range=90d',
      headers: auth(),
    });
    expect(list.statusCode).toBe(200);
    const j = list.json().items[0];
    expect(j).toMatchObject({
      status: 'active',
      checkout: { externalId: 'chk_1', phoneMasked: '+49*******678', totalMinor: 4999 },
    });
    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/journeys/${j.id}`,
      headers: auth(),
    });
    expect(detail.json().events.map((e: { type: string }) => e.type)).toContain('sms_sent');
    const other = await register(app, 'b@b.test', 'Tenant B');
    const x = await app.inject({
      method: 'GET',
      url: `/api/v1/journeys/${j.id}`,
      headers: { authorization: `Bearer ${other.body.accessToken}` },
    });
    expect(x.statusCode).toBe(404);
  });

  it('SSE stream without a cursor starts at "now" (no history replay)', async () => {
    await ingest(abandonedEvent({ sms: true }), T('2026-12-01T10:01:00Z'));
    await runJourneys(queue, T('2026-12-01T10:30:00Z'));
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/journeys/stream?once=1',
      headers: auth(),
    });
    expect(res.body).not.toContain('event: journey');
  });

  it('SSE stream emits journey events after a cursor', async () => {
    await ingest(abandonedEvent({ sms: true }), T('2026-12-01T10:01:00Z'));
    await runJourneys(queue, T('2026-12-01T10:30:00Z'));
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/journeys/stream?after=0&once=1',
      headers: auth(),
    });
    expect(res.headers['content-type']).toMatch(/text\/event-stream/);
    expect(res.body).toMatch(/event: journey\nid: \d+\ndata: \{.*"type":"created"/);
    expect(res.body).not.toContain(PHONE);
  });

  it('fast-forward runs the next step now (simulated mode only), still honoring quiet hours', async () => {
    await ingest(abandonedEvent({ sms: true }), T('2026-12-01T10:01:00Z'));
    const j = await journey();
    const ff = await app.inject({
      method: 'POST',
      url: `/api/v1/simulator/journeys/${j.id}/fast-forward`,
      headers: auth(),
    });
    expect(ff.statusCode).toBe(202);
    expect(new Date((await journey()).next_step_at).getTime()).toBeLessThanOrEqual(CLOCK.getTime());
    await settings({ simulatedMode: false });
    const blocked = await app.inject({
      method: 'POST',
      url: `/api/v1/simulator/journeys/${j.id}/fast-forward`,
      headers: auth(),
    });
    expect(blocked.statusCode).toBe(409);
    const inbound = await app.inject({
      method: 'POST',
      url: '/api/v1/simulator/inbound',
      headers: auth(),
      payload: { phone: PHONE, body: 'hi' },
    });
    expect(inbound.statusCode).toBe(409);
  });
});

describe('one active journey per phone', () => {
  it('a second cart from the same phone inside an open journey is merged, not contacted twice', async () => {
    await ingest(abandonedEvent({ sms: true, checkoutId: 'p1' }), T('2026-12-01T10:01:00Z'));
    await ingest(abandonedEvent({ sms: true, checkoutId: 'p2' }), T('2026-12-01T10:05:00Z'));
    expect((await ownerQuery('SELECT count(*)::int AS n FROM recovery_journeys')).rows[0].n).toBe(
      1,
    );
    expect(
      (
        await ownerQuery(
          `SELECT count(*)::int AS n FROM journey_events WHERE type = 'checkout_merged'`,
        )
      ).rows[0].n,
    ).toBe(1);
    await runJourneys(queue, T('2026-12-01T10:30:00Z'));
    expect((await ownerQuery('SELECT count(*)::int AS n FROM outbound_messages')).rows[0].n).toBe(
      1,
    );
  });
});
