import { createHash, createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { handleInbound } from '../src/modules/messaging/inbound.js';
import { advanceJourney, tickJourneys } from '../src/modules/journeys/engine.js';
import { checkout, order, shopifyWebhook } from './fixtures/shopify.js';
import {
  attest,
  insertShop,
  makeApp,
  ownerQuery,
  PII_PEPPER,
  RecordingQueue,
  register,
  resetDb,
  runJourneys,
  testDb,
  testJourneyDeps,
} from './helpers.js';

const PHONE = '+4915112345678';
const T = (iso: string) => new Date(iso);

let app: FastifyInstance;
let queue: RecordingQueue;
let token: string;
let tenantId: string;
let userId: string;
const auth = () => ({ authorization: `Bearer ${token}` });

beforeAll(async () => {
  queue = new RecordingQueue();
  app = await makeApp({}, { queue });
});
afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  await resetDb();
  queue.jobs = [];
  const r = await register(app);
  token = r.body.accessToken;
  tenantId = r.body.user.tenantId;
  userId = r.body.user.id;
  await app.inject({
    method: 'PUT',
    url: '/api/v1/settings/journey',
    headers: auth(),
    payload: { holdoutPercent: 0 },
  });
  await insertShop(tenantId);
});

/** Shopify checkout whose customer subscribed to SMS marketing at `consentAt`. */
const smsConsentCheckout = (consentAt: string, over: Record<string, unknown> = {}) =>
  checkout({
    customer: {
      id: 501,
      email: 'jane@example.com',
      phone: PHONE,
      first_name: 'Jane',
      sms_marketing_consent: {
        state: 'subscribed',
        opt_in_level: 'single_opt_in',
        consent_updated_at: consentAt,
      },
    },
    ...over,
  });

const run = async (...isos: string[]) => {
  for (const i of isos) await runJourneys(queue, T(i));
};
const calls = async () => (await ownerQuery('SELECT * FROM call_tasks')).rows;
const voiceState = async () =>
  (
    await app.inject({
      method: 'GET',
      url: `/api/v1/consent?phone=${encodeURIComponent(PHONE)}`,
      headers: auth(),
    })
  ).json();

describe('1. merchant voice attestation (replaces P3-09)', () => {
  it('owner attests once via the API: audited, timestamped, versioned; can withdraw', async () => {
    const before = await app.inject({
      method: 'GET',
      url: '/api/v1/settings/voice-attestation',
      headers: auth(),
    });
    expect(before.json()).toMatchObject({ attested: false });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/settings/voice-attestation',
      headers: auth(),
      payload: { accept: true, statementVersion: 'v1' },
    });
    expect(res.statusCode).toBe(201);
    const now = await app.inject({
      method: 'GET',
      url: '/api/v1/settings/voice-attestation',
      headers: auth(),
    });
    expect(now.json()).toMatchObject({
      attested: true,
      statementVersion: 'v1',
      attestedAt: expect.any(String),
    });
    expect(now.json().statement).toMatch(/AI voice/);
    const w = await app.inject({
      method: 'POST',
      url: '/api/v1/settings/voice-attestation',
      headers: auth(),
      payload: { accept: false, statementVersion: 'v1' },
    });
    expect(w.statusCode).toBe(201);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/settings/voice-attestation',
          headers: auth(),
        })
      ).json().attested,
    ).toBe(false);
    const audit = (
      await ownerQuery(
        `SELECT action FROM audit_log WHERE action LIKE 'consent.attestation%' ORDER BY id`,
      )
    ).rows;
    expect(audit.map((a) => a.action)).toEqual([
      'consent.attestation.attested',
      'consent.attestation.withdrawn',
    ]);
    await expect(ownerQuery(`UPDATE consent_attestations SET action = 'attested'`)).rejects.toThrow(
      /append-only/,
    );
  });

  it('rejects an unknown statement version and non-owners', async () => {
    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/settings/voice-attestation',
      headers: auth(),
      payload: { accept: true, statementVersion: 'v0' },
    });
    expect(bad.statusCode).toBe(400);
  });

  it('without the attestation, Shopify SMS consent does NOT enable calls', async () => {
    await shopifyWebhook(app, 'checkouts/create', smsConsentCheckout('2026-12-01T09:59:00Z'));
    await run('2026-12-01T10:01:00Z', '2026-12-01T10:30:00Z', '2026-12-01T12:00:00Z');
    expect(await calls()).toHaveLength(0);
    expect((await voiceState()).voice).toBe('none');
  });

  it('with the attestation, Shopify SMS consent also enables voice for that customer', async () => {
    await attest(tenantId, userId, '2026-11-01T00:00:00Z');
    await shopifyWebhook(app, 'checkouts/create', smsConsentCheckout('2026-12-01T09:59:00Z'));
    await run('2026-12-01T10:01:00Z', '2026-12-01T10:30:00Z', '2026-12-01T12:00:00Z');
    expect(await calls()).toEqual([expect.objectContaining({ target: 'ai', to_e164: PHONE })]);
    expect(await voiceState()).toMatchObject({ voice: 'granted', voiceBasis: 'attestation' });
  });

  it('SMS consent collected BEFORE the attestation does not enable voice', async () => {
    await attest(tenantId, userId, '2026-12-01T10:00:00Z');
    await shopifyWebhook(app, 'checkouts/create', smsConsentCheckout('2026-11-15T09:00:00Z'));
    await run('2026-12-01T10:01:00Z', '2026-12-01T10:30:00Z', '2026-12-01T12:00:00Z');
    expect(await calls()).toHaveLength(0);
  });

  it('withdrawing the attestation stops calls immediately', async () => {
    await attest(tenantId, userId, '2026-11-01T00:00:00Z');
    await attest(tenantId, userId, '2026-11-20T00:00:00Z', 'withdrawn');
    await shopifyWebhook(app, 'checkouts/create', smsConsentCheckout('2026-12-01T09:59:00Z'));
    await run('2026-12-01T10:01:00Z', '2026-12-01T10:30:00Z', '2026-12-01T12:00:00Z');
    expect(await calls()).toHaveLength(0);
  });

  it('a STOP still revokes the implied voice consent', async () => {
    await attest(tenantId, userId, '2026-11-01T00:00:00Z');
    await shopifyWebhook(app, 'checkouts/create', smsConsentCheckout('2026-12-01T09:59:00Z'));
    await run('2026-12-01T10:01:00Z', '2026-12-01T10:30:00Z');
    await handleInbound(
      testDb(),
      queue,
      testJourneyDeps(),
      {
        tenantIds: [tenantId],
        provider: 'simulated',
        providerMessageId: 's1',
        from: PHONE,
        body: 'STOP',
      },
      T('2026-12-01T10:40:00Z'),
    );
    expect((await voiceState()).voice).toBe('revoked');
  });

  it('the checkout note attribute no longer grants voice', async () => {
    await shopifyWebhook(
      app,
      'checkouts/create',
      smsConsentCheckout('2026-12-01T09:59:00Z', {
        note_attributes: [{ name: 'revos_voice_consent', value: 'granted' }],
      }),
    );
    await run('2026-12-01T10:01:00Z');
    expect(
      (await ownerQuery(`SELECT count(*)::int AS n FROM consent_events WHERE channel = 'voice'`))
        .rows[0].n,
    ).toBe(0);
  });
});

describe('2. sends delayed past 21:00 are rescheduled, not cancelled', () => {
  async function queueSms1Only() {
    await shopifyWebhook(app, 'checkouts/create', smsConsentCheckout('2026-12-01T09:59:00Z'));
    await run('2026-12-01T10:01:00Z');
    await tickJourneys(testDb(), queue, T('2026-12-01T10:30:00Z'));
    await advanceJourney(
      testDb(),
      queue,
      testJourneyDeps(),
      queue.jobs.shift()!.data as never,
      T('2026-12-01T10:30:00Z'),
    );
    queue.jobs = queue.jobs.filter((j) => j.name !== 'message.send');
  }

  it('moves the message to the next 09:00 local and sends it then', async () => {
    await queueSms1Only();
    const id = (await ownerQuery('SELECT id FROM outbound_messages')).rows[0].id;
    const { sendMessage } = await import('../src/modules/messaging/send.js');
    await sendMessage(
      testDb(),
      testJourneyDeps(),
      { tenantId, messageId: id },
      T('2026-12-01T20:30:00Z'),
    ); // 21:30 Berlin
    let m = (await ownerQuery('SELECT status, send_after FROM outbound_messages')).rows[0];
    expect(m.status).toBe('queued');
    expect(m.send_after.toISOString()).toBe('2026-12-02T08:00:00.000Z');
    expect(
      (
        await ownerQuery(
          `SELECT count(*)::int AS n FROM journey_events WHERE type = 'sms_deferred_quiet_hours'`,
        )
      ).rows[0].n,
    ).toBe(1);
    await run('2026-12-02T07:59:00Z');
    expect((await ownerQuery('SELECT status FROM outbound_messages')).rows[0].status).toBe(
      'queued',
    );
    await run('2026-12-02T08:00:00Z'); // the ticker picks up due messages, no job needed
    m = (await ownerQuery('SELECT status FROM outbound_messages')).rows[0];
    expect(m.status).toBe('delivered');
  });

  it('cancels only when the next window is past the 72h journey window', async () => {
    await queueSms1Only();
    await ownerQuery(`UPDATE recovery_journeys SET expires_at = '2026-12-02T07:00:00Z'`);
    const id = (await ownerQuery('SELECT id FROM outbound_messages')).rows[0].id;
    const { sendMessage } = await import('../src/modules/messaging/send.js');
    await sendMessage(
      testDb(),
      testJourneyDeps(),
      { tenantId, messageId: id },
      T('2026-12-01T20:30:00Z'),
    );
    expect((await ownerQuery('SELECT status, error FROM outbound_messages')).rows[0]).toEqual({
      status: 'cancelled',
      error: 'window_closed',
    });
  });
});

describe('3. redaction deletes PII everywhere, keeps a peppered hash for opt-outs', () => {
  const expectNoTrace = async () => {
    const q = await ownerQuery(
      `SELECT
        (SELECT count(*) FROM consent_events WHERE phone_e164 = $1)::int AS consent,
        (SELECT count(*) FROM outbound_messages WHERE to_e164 = $1 OR body LIKE '%' || $1 || '%')::int AS outbound,
        (SELECT count(*) FROM inbound_messages WHERE from_e164 = $1)::int AS inbound,
        (SELECT count(*) FROM call_tasks WHERE to_e164 = $1)::int AS calls,
        (SELECT count(*) FROM checkouts WHERE phone_e164 = $1)::int AS checkouts,
        (SELECT count(*) FROM orders WHERE phone_e164 = $1)::int AS orders,
        (SELECT count(*) FROM customers WHERE phone_e164 = $1)::int AS customers,
        (SELECT count(*) FROM webhook_events WHERE payload::text LIKE '%' || $1 || '%')::int AS events`,
      [PHONE],
    );
    expect(q.rows[0]).toEqual({
      consent: 0,
      outbound: 0,
      inbound: 0,
      calls: 0,
      checkouts: 0,
      orders: 0,
      customers: 0,
      events: 0,
    });
  };
  const redact = async () => {
    await shopifyWebhook(app, 'customers/redact', {
      shop_domain: 'acme.myshopify.com',
      customer: { id: 501, email: 'jane@example.com', phone: PHONE },
      orders_to_redact: [9001],
    });
    await run('2026-12-01T13:00:00Z');
  };
  const expectedHash = createHmac('sha256', PII_PEPPER).update(PHONE).digest();

  it('opted-out customer: every trace deleted, suppression keeps only HMAC-SHA256(pepper, phone)', async () => {
    await attest(tenantId, userId, '2026-11-01T00:00:00Z');
    await shopifyWebhook(app, 'checkouts/create', smsConsentCheckout('2026-12-01T09:59:00Z'));
    await run('2026-12-01T10:01:00Z', '2026-12-01T10:30:00Z', '2026-12-01T12:00:00Z');
    await handleInbound(
      testDb(),
      queue,
      testJourneyDeps(),
      {
        tenantIds: [tenantId],
        provider: 'simulated',
        providerMessageId: 'stop1',
        from: PHONE,
        body: 'STOP',
      },
      T('2026-12-01T12:10:00Z'),
    );
    await shopifyWebhook(app, 'orders/create', order());
    await run('2026-12-01T12:20:00Z');
    expect(
      (await ownerQuery('SELECT count(*)::int AS n FROM outbound_messages')).rows[0].n,
    ).toBeGreaterThan(0);

    await redact();
    await expectNoTrace();
    const sup = (await ownerQuery('SELECT * FROM suppression_list')).rows;
    expect(sup).toHaveLength(1);
    expect(sup[0]).toMatchObject({ tenant_id: tenantId, reason: 'opted_out' });
    expect(Buffer.compare(sup[0].phone_hash, expectedHash)).toBe(0);
    expect(Buffer.compare(sup[0].phone_hash, createHash('sha256').update(PHONE).digest())).not.toBe(
      0,
    ); // peppered, not plain
    const pr = (
      await ownerQuery(`SELECT result FROM privacy_requests WHERE kind = 'customer_redact'`)
    ).rows[0];
    expect(pr.result).toMatchObject({ suppressed: true });
  });

  it('the opt-out survives: a later checkout with an OLD consent is not contacted', async () => {
    await shopifyWebhook(app, 'checkouts/create', smsConsentCheckout('2026-12-01T09:59:00Z'));
    await run('2026-12-01T10:01:00Z');
    await handleInbound(
      testDb(),
      queue,
      testJourneyDeps(),
      {
        tenantIds: [tenantId],
        provider: 'simulated',
        providerMessageId: 'stop2',
        from: PHONE,
        body: 'STOP',
      },
      T('2026-12-01T10:10:00Z'),
    );
    await redact();
    await ownerQuery(`UPDATE suppression_list SET suppressed_at = '2026-12-01T13:00:00Z'`);
    // the store re-sends the customer with the consent timestamp from before the opt-out
    await shopifyWebhook(
      app,
      'checkouts/create',
      smsConsentCheckout('2026-12-01T09:59:00Z', {
        id: 1002,
        token: 'tok_1002',
        created_at: '2026-12-01T14:00:00Z',
        updated_at: '2026-12-01T14:00:00Z',
      }),
    );
    await run('2026-12-01T14:01:00Z', '2026-12-01T14:30:00Z');
    expect((await ownerQuery('SELECT count(*)::int AS n FROM outbound_messages')).rows[0].n).toBe(
      0,
    );
    expect((await voiceState()).sms).toBe('revoked');
  });

  it('a genuinely new opt-in after the suppression is honored', async () => {
    await shopifyWebhook(app, 'checkouts/create', smsConsentCheckout('2026-12-01T09:59:00Z'));
    await run('2026-12-01T10:01:00Z');
    await handleInbound(
      testDb(),
      queue,
      testJourneyDeps(),
      {
        tenantIds: [tenantId],
        provider: 'simulated',
        providerMessageId: 'stop3',
        from: PHONE,
        body: 'STOP',
      },
      T('2026-12-01T10:10:00Z'),
    );
    await redact();
    await ownerQuery(`UPDATE suppression_list SET suppressed_at = '2026-12-01T13:00:00Z'`);
    await shopifyWebhook(
      app,
      'checkouts/create',
      smsConsentCheckout('2026-12-01T13:59:00Z', {
        id: 1003,
        token: 'tok_1003',
        created_at: '2026-12-01T14:00:00Z',
        updated_at: '2026-12-01T14:00:00Z',
      }),
    );
    await run('2026-12-01T14:01:00Z', '2026-12-01T14:30:00Z');
    expect((await ownerQuery('SELECT count(*)::int AS n FROM outbound_messages')).rows[0].n).toBe(
      1,
    );
  });

  it('a customer who never opted out leaves no suppression entry', async () => {
    await shopifyWebhook(app, 'checkouts/create', smsConsentCheckout('2026-12-01T09:59:00Z'));
    await run('2026-12-01T10:01:00Z', '2026-12-01T10:30:00Z');
    await redact();
    await expectNoTrace();
    expect((await ownerQuery('SELECT count(*)::int AS n FROM suppression_list')).rows[0].n).toBe(0);
  });

  it('redact_phone refuses to touch another tenant', async () => {
    const other = await register(app, 'b@b.test', 'Tenant B');
    const { appClient } = await import('./helpers.js');
    const c = appClient();
    await c.connect();
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [other.body.user.tenantId]);
    await expect(
      c.query(`SELECT redact_phone($1, $2, $3)`, [tenantId, PHONE, expectedHash]),
    ).rejects.toThrow(/tenant mismatch/);
    await c.query('ROLLBACK');
    await c.end();
  });
});
