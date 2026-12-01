import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { TwilioSmsProvider } from '../src/modules/messaging/providers.js';
import { verifyTwilioSignature } from '../src/modules/messaging/twilio-signature.js';
import { abandonedEvent, createKey, PHONE, sendGeneric } from './fixtures/generic.js';
import {
  makeApp,
  ownerQuery,
  RecordingQueue,
  register,
  resetDb,
  runJourneys,
  testJourneyDeps,
} from './helpers.js';

const AUTH_TOKEN = 'twilio_test_auth_token';
const BASE = 'https://api.test';

function twilioSig(url: string, params: Record<string, string>, token = AUTH_TOKEN) {
  const data =
    url +
    Object.keys(params)
      .sort()
      .map((k) => k + params[k])
      .join('');
  return createHmac('sha1', token).update(data).digest('base64');
}

class FakeTwilio extends TwilioSmsProvider {
  sent: { to: string; body: string; statusCallback?: string }[] = [];
  constructor() {
    super('ACtest', AUTH_TOKEN, '+15005550006');
  }
  override async send(m: { to: string; body: string; statusCallback?: string }) {
    this.sent.push(m);
    return { providerMessageId: `SM${this.sent.length.toString().padStart(32, '0')}` };
  }
}

let app: FastifyInstance;
let queue: RecordingQueue;
let token: string;
let tenantId: string;
let twilio: FakeTwilio;

beforeAll(async () => {
  queue = new RecordingQueue();
  app = await makeApp(
    {
      TWILIO_AUTH_TOKEN: AUTH_TOKEN,
      TWILIO_ACCOUNT_SID: 'ACtest',
      TWILIO_FROM_NUMBER: '+15005550006',
    },
    // Frozen clock for the webhooks: right after the journey steps below (13:00 in Berlin).
    { queue, clock: () => new Date('2026-12-01T12:00:00Z') },
  );
});
afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  await resetDb();
  queue.jobs = [];
  twilio = new FakeTwilio();
  const r = await register(app);
  token = r.body.accessToken;
  tenantId = r.body.user.tenantId;
  await app.inject({
    method: 'PUT',
    url: '/api/v1/settings/journey',
    headers: { authorization: `Bearer ${token}` },
    payload: { holdoutPercent: 0, simulatedMode: false },
  });
  const key = await createKey(app, token);
  await sendGeneric(app, key, abandonedEvent({ sms: true, voice: true }));
  const deps = testJourneyDeps({
    twilio,
    env: { ...testJourneyDeps().env, TWILIO_AUTH_TOKEN: AUTH_TOKEN },
  });
  await runJourneys(queue, new Date('2026-12-01T10:01:00Z'), deps);
  await runJourneys(queue, new Date('2026-12-01T10:30:00Z'), deps);
});

const form = (p: Record<string, string>) => new URLSearchParams(p).toString();
function post(path: string, params: Record<string, string>, sig?: string) {
  return app.inject({
    method: 'POST',
    url: path,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-twilio-signature': sig ?? twilioSig(`${BASE}${path}`, params),
    },
    payload: form(params),
  });
}

describe('real-mode sending via Twilio', () => {
  it('uses Twilio when the tenant is not in simulated mode, with a status callback URL', async () => {
    expect(twilio.sent).toHaveLength(1);
    expect(twilio.sent[0]).toMatchObject({
      to: PHONE,
      statusCallback: `${BASE}/webhooks/twilio/status`,
    });
    const m = (
      await ownerQuery('SELECT provider, provider_message_id, status FROM outbound_messages')
    ).rows[0];
    expect(m).toMatchObject({ provider: 'twilio', status: 'sent' });
    expect(m.provider_message_id).toMatch(/^SM/);
  });
});

describe('POST /webhooks/twilio/sms', () => {
  const inbound = (body: string, sid = 'SMin0001') => ({
    MessageSid: sid,
    From: PHONE,
    To: '+15005550006',
    Body: body,
    AccountSid: 'ACtest',
  });

  it('rejects a bad signature (403) and stores nothing', async () => {
    const res = await post('/webhooks/twilio/sms', inbound('STOP'), 'bad-signature');
    expect(res.statusCode).toBe(403);
    expect((await ownerQuery('SELECT count(*)::int AS n FROM inbound_messages')).rows[0].n).toBe(0);
  });

  it('STOP: revokes consent for the tenant that texted this phone and replies with TwiML', async () => {
    const res = await post('/webhooks/twilio/sms', inbound('STOP'));
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/xml/);
    expect(res.body).toMatch(/<Response><Message>.*unsubscribed.*<\/Message><\/Response>/i);
    const c = (
      await ownerQuery(
        `SELECT tenant_id, channel, action FROM consent_events WHERE source = 'keyword'`,
      )
    ).rows;
    expect(c).toHaveLength(2);
    expect(c.every((r) => r.tenant_id === tenantId && r.action === 'revoked')).toBe(true);
    expect((await ownerQuery('SELECT status FROM recovery_journeys')).rows[0].status).toBe(
      'opted_out',
    );
  });

  it('a message from a phone we never texted gets an empty response', async () => {
    const res = await post('/webhooks/twilio/sms', { ...inbound('STOP'), From: '+12025550199' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
  });

  it('escapes XML in replies', async () => {
    await ownerQuery(`UPDATE tenants SET name = 'A & B <Shop>'`);
    const res = await post('/webhooks/twilio/sms', inbound('HELP', 'SMhelp'));
    expect(res.body).toContain('A &amp; B &lt;Shop&gt;');
  });
});

describe('POST /webhooks/twilio/status', () => {
  const sid = async () =>
    (await ownerQuery('SELECT provider_message_id FROM outbound_messages')).rows[0]
      .provider_message_id;

  it('updates delivery status; never goes backwards', async () => {
    const id = await sid();
    expect(
      (await post('/webhooks/twilio/status', { MessageSid: id, MessageStatus: 'delivered' }))
        .statusCode,
    ).toBe(204);
    expect((await ownerQuery('SELECT status FROM outbound_messages')).rows[0].status).toBe(
      'delivered',
    );
    await post('/webhooks/twilio/status', { MessageSid: id, MessageStatus: 'sent' });
    expect((await ownerQuery('SELECT status FROM outbound_messages')).rows[0].status).toBe(
      'delivered',
    );
  });

  it('records failures with the error code', async () => {
    const id = await sid();
    await post('/webhooks/twilio/status', {
      MessageSid: id,
      MessageStatus: 'undelivered',
      ErrorCode: '30005',
    });
    expect((await ownerQuery('SELECT status, error FROM outbound_messages')).rows[0]).toEqual({
      status: 'failed',
      error: 'twilio_30005',
    });
  });

  it('rejects a bad signature (403)', async () => {
    expect(
      (
        await post(
          '/webhooks/twilio/status',
          { MessageSid: await sid(), MessageStatus: 'delivered' },
          'nope',
        )
      ).statusCode,
    ).toBe(403);
  });
});

describe('Twilio signature + REST contract', () => {
  it('verifies X-Twilio-Signature (url + sorted params, HMAC-SHA1)', () => {
    const p = { b: '2', a: '1' };
    const sig = twilioSig('https://x/y', p);
    expect(verifyTwilioSignature('https://x/y', p, sig, AUTH_TOKEN)).toBe(true);
    expect(verifyTwilioSignature('https://x/y', { ...p, a: '9' }, sig, AUTH_TOKEN)).toBe(false);
    expect(verifyTwilioSignature('https://x/y', p, undefined, AUTH_TOKEN)).toBe(false);
  });

  it('sends via the Messages API with basic auth and form fields', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ sid: 'SMabc' }), { status: 201 });
    }) as unknown as typeof fetch;
    const p = new TwilioSmsProvider('ACx', 'tok', '+15005550006', fetchFn);
    expect(await p.send({ to: PHONE, body: 'hi', statusCallback: 'https://cb' })).toEqual({
      providerMessageId: 'SMabc',
    });
    expect(calls[0]!.url).toBe('https://api.twilio.com/2010-04-01/Accounts/ACx/Messages.json');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(
      `Basic ${Buffer.from('ACx:tok').toString('base64')}`,
    );
    expect(Object.fromEntries(new URLSearchParams(String(calls[0]!.init.body)))).toEqual({
      To: PHONE,
      From: '+15005550006',
      Body: 'hi',
      StatusCallback: 'https://cb',
    });
    const failing = new TwilioSmsProvider(
      'ACx',
      'tok',
      '+1',
      (async () => new Response('{"code":21211}', { status: 400 })) as unknown as typeof fetch,
    );
    await expect(failing.send({ to: PHONE, body: 'x' })).rejects.toThrow(/400/);
  });
});
