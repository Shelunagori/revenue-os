import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { TwilioVoiceProvider } from '../src/modules/voice/providers.js';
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

const AUTH = 'twilio_test_auth_token';
const BASE = 'https://api.test';
const sig = (url: string, p: Record<string, string>) =>
  createHmac('sha1', AUTH)
    .update(
      url +
        Object.keys(p)
          .sort()
          .map((k) => k + p[k])
          .join(''),
    )
    .digest('base64');

class FakeTwilioVoice extends TwilioVoiceProvider {
  placed: Record<string, unknown>[] = [];
  constructor() {
    super('ACtest', AUTH, '+15005550006');
  }
  override async placeCall(p: {
    to: string;
    answerUrl: string;
    statusUrl: string;
    machineDetection: boolean;
  }) {
    this.placed.push(p);
    return { callSid: `CA${String(this.placed.length).padStart(32, '0')}` };
  }
}

let app: FastifyInstance;
let queue: RecordingQueue;
let voice: FakeTwilioVoice;
let callId: string;

beforeAll(async () => {
  queue = new RecordingQueue();
  app = await makeApp(
    { TWILIO_AUTH_TOKEN: AUTH, TWILIO_ACCOUNT_SID: 'ACtest', TWILIO_FROM_NUMBER: '+15005550006' },
    // Frozen clock for the webhooks: just after the call is placed at 12:01Z (13:02 in Berlin).
    { queue, clock: () => new Date('2026-12-01T12:02:00Z') },
  );
});
afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  await resetDb();
  queue.jobs = [];
  voice = new FakeTwilioVoice();
  const r = await register(app);
  const h = { authorization: `Bearer ${r.body.accessToken}` };
  await app.inject({
    method: 'PUT',
    url: '/api/v1/settings/journey',
    headers: h,
    payload: { holdoutPercent: 0, simulatedMode: false },
  });
  const key = await createKey(app, r.body.accessToken);
  await sendGeneric(app, key, abandonedEvent({ sms: true, voice: true }));
  const base = testJourneyDeps();
  const deps = testJourneyDeps({
    env: { ...base.env, TWILIO_AUTH_TOKEN: AUTH },
    voice: { simulated: base.voice.simulated, twilio: voice },
  });
  for (const t of [
    '2026-12-01T10:01:00Z',
    '2026-12-01T10:30:00Z',
    '2026-12-01T12:00:00Z',
    '2026-12-01T12:01:00Z',
  ]) {
    await runJourneys(queue, new Date(t), deps);
  }
  callId = (await ownerQuery('SELECT id FROM calls')).rows[0].id;
});

function hook(path: string, params: Record<string, string>, signature?: string) {
  return app.inject({
    method: 'POST',
    url: path,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-twilio-signature': signature ?? sig(`${BASE}${path}`, params),
    },
    payload: new URLSearchParams(params).toString(),
  });
}

describe('Twilio voice (turn-based Gather)', () => {
  it('places the call with answering-machine detection and signed callback URLs', () => {
    expect(voice.placed[0]).toMatchObject({
      to: PHONE,
      machineDetection: true,
      answerUrl: `${BASE}/webhooks/twilio/voice/answer?callId=${callId}`,
      statusUrl: `${BASE}/webhooks/twilio/voice/status?callId=${callId}`,
    });
  });

  it('rejects unsigned webhooks (403)', async () => {
    expect(
      (await hook(`/webhooks/twilio/voice/answer?callId=${callId}`, { AnsweredBy: 'human' }, 'bad'))
        .statusCode,
    ).toBe(403);
  });

  it('answer by a human: disclosure inside a speech Gather that posts to the turn URL', async () => {
    const res = await hook(`/webhooks/twilio/voice/answer?callId=${callId}`, {
      CallSid: 'CA1',
      AnsweredBy: 'human',
    });
    expect(res.headers['content-type']).toMatch(/text\/xml/);
    expect(res.body).toMatch(
      /<Gather input="speech" action="https:\/\/api\.test\/webhooks\/twilio\/voice\/turn\?callId=[0-9a-f-]+"/,
    );
    expect(res.body).toMatch(
      /<Say[^>]*>Hi, this is an automated assistant calling on behalf of Acme Store/,
    );
  });

  it('answer by a machine: hang up, no message left', async () => {
    const res = await hook(`/webhooks/twilio/voice/answer?callId=${callId}`, {
      CallSid: 'CA1',
      AnsweredBy: 'machine_start',
    });
    expect(res.body).toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
  });

  it('turn: speech -> agent reply; a final action says goodbye and hangs up', async () => {
    await hook(`/webhooks/twilio/voice/answer?callId=${callId}`, {
      CallSid: 'CA1',
      AnsweredBy: 'human',
    });
    const res = await hook(`/webhooks/twilio/voice/turn?callId=${callId}`, {
      CallSid: 'CA1',
      SpeechResult: 'yes send me the link',
      Confidence: '0.9',
    });
    expect(res.body).toMatch(/<Say[^>]*>.*<\/Say><Hangup\/><\/Response>$/);
  });

  it('status callback finalizes the call', async () => {
    await hook(`/webhooks/twilio/voice/status?callId=${callId}`, {
      CallSid: 'CA1',
      CallStatus: 'busy',
    });
    expect((await ownerQuery('SELECT status FROM calls')).rows[0].status).toBe('busy');
  });

  it('REST contract: Calls API with AMD, StatusCallback and basic auth', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ sid: 'CAabc' }), { status: 201 });
    }) as unknown as typeof fetch;
    const p = new TwilioVoiceProvider('ACx', 'tok', '+15005550006', fetchFn);
    expect(
      await p.placeCall({
        to: PHONE,
        answerUrl: 'https://a',
        statusUrl: 'https://s',
        machineDetection: true,
      }),
    ).toEqual({ callSid: 'CAabc' });
    expect(calls[0]!.url).toBe('https://api.twilio.com/2010-04-01/Accounts/ACx/Calls.json');
    const form = new URLSearchParams(String(calls[0]!.init.body));
    expect(Object.fromEntries(form)).toMatchObject({
      To: PHONE,
      From: '+15005550006',
      Url: 'https://a',
      StatusCallback: 'https://s',
      MachineDetection: 'Enable',
    });
    expect(form.getAll('StatusCallbackEvent')).toEqual(['completed']);
  });
});
