import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { FakeLlm } from '../src/modules/llm/providers.js';
import { onAnswered, onCallStatus, onSpeech, placeAiCall } from '../src/modules/voice/core.js';
import { abandonedEvent, createKey, PHONE, sendGeneric } from './fixtures/generic.js';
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

let app: FastifyInstance;
let queue: RecordingQueue;
let token: string;
let tenantId: string;
const T = (iso: string) => new Date(iso);
const auth = () => ({ authorization: `Bearer ${token}` });

beforeAll(async () => {
  queue = new RecordingQueue();
  app = await makeApp({}, { queue, clock: () => new Date('2026-12-01T13:00:00Z') });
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
  await app.inject({
    method: 'PUT',
    url: '/api/v1/settings/journey',
    headers: auth(),
    payload: { holdoutPercent: 0 },
  });
});

async function journeyAtCallStep(opts: { voice?: boolean; sms?: boolean } = {}) {
  const key = await createKey(app, token);
  await sendGeneric(app, key, abandonedEvent({ sms: opts.sms ?? true, voice: opts.voice ?? true }));
  for (const t of ['2026-12-01T10:01:00Z', '2026-12-01T10:30:00Z', '2026-12-01T12:00:00Z'])
    await runJourneys(queue, T(t));
}
const call = async () => (await ownerQuery('SELECT * FROM calls')).rows[0];
const task = async (target = 'ai') =>
  (await ownerQuery('SELECT * FROM call_tasks WHERE target = $1', [target])).rows[0];
const turns = async () =>
  (await ownerQuery('SELECT speaker, text FROM call_turns ORDER BY seq')).rows;

describe('dialer', () => {
  it('dials a due AI task once, in the window, with voice consent', async () => {
    await journeyAtCallStep();
    await runJourneys(queue, T('2026-12-01T12:01:00Z'));
    const c = await call();
    expect(c).toMatchObject({
      mode: 'ai',
      provider: 'simulated',
      status: 'ringing',
      to_e164: PHONE,
    });
    expect(c.provider_call_sid).toMatch(/^SIMCA/);
    expect(await task()).toMatchObject({ status: 'in_progress', attempts: 1 });
    await runJourneys(queue, T('2026-12-01T12:02:00Z'));
    expect((await ownerQuery('SELECT count(*)::int AS n FROM calls')).rows[0].n).toBe(1);
  });

  it('concurrent dial jobs for the same task place one call', async () => {
    await journeyAtCallStep();
    const t = await task();
    const deps = testJourneyDeps();
    await Promise.all(
      [1, 2, 3].map(() =>
        placeAiCall(testDb(), queue, deps, { tenantId, taskId: t.id }, T('2026-12-01T12:01:00Z')),
      ),
    );
    expect((await ownerQuery('SELECT count(*)::int AS n FROM calls')).rows[0].n).toBe(1);
  });

  it('voice consent revoked before dialing: no call, task cancelled', async () => {
    await journeyAtCallStep();
    await ownerQuery(
      `INSERT INTO consent_events (tenant_id, phone_e164, channel, action, source, occurred_at) VALUES ($1, $2, 'voice', 'revoked', 'manual', '2026-12-01T12:00:30Z')`,
      [tenantId, PHONE],
    );
    await runJourneys(queue, T('2026-12-01T12:01:00Z'));
    expect(await call()).toBeUndefined();
    expect(await task()).toMatchObject({ status: 'cancelled', outcome: 'no_voice_consent' });
  });

  it('a dial that wakes up at night is rescheduled to the next window', async () => {
    await journeyAtCallStep();
    const t = await task();
    await placeAiCall(
      testDb(),
      queue,
      testJourneyDeps(),
      { tenantId, taskId: t.id },
      T('2026-12-01T20:30:00Z'),
    );
    expect(await call()).toBeUndefined();
    const after = await task();
    expect(after.status).toBe('pending');
    expect(after.not_before.toISOString()).toBe('2026-12-02T08:00:00.000Z');
  });

  it('ended journeys never get dialed', async () => {
    await journeyAtCallStep();
    await ownerQuery(`UPDATE recovery_journeys SET status = 'recovered'`);
    await runJourneys(queue, T('2026-12-01T12:01:00Z'));
    expect(await call()).toBeUndefined();
  });
});

describe('AI conversation (simulated provider, same core as Twilio)', () => {
  async function answered(llm = new FakeLlm()) {
    await journeyAtCallStep();
    await runJourneys(queue, T('2026-12-01T12:01:00Z'));
    const c = await call();
    const deps = testJourneyDeps({ llm });
    const first = await onAnswered(
      testDb(),
      deps,
      { callId: c.id, answeredBy: 'human' },
      T('2026-12-01T12:01:10Z'),
    );
    return { c, deps, first };
  }

  it('the first thing said is the automated-assistant disclosure', async () => {
    const { first } = await answered();
    expect(first).toMatchObject({ gather: true, hangup: false });
    expect(first.say).toMatch(
      /^Hi, this is an automated assistant calling on behalf of Acme Store/,
    );
    expect((await turns())[0]).toMatchObject({ speaker: 'agent' });
    expect((await call()).status).toBe('in_progress');
  });

  it('voicemail is detected and we hang up without leaving a message', async () => {
    await journeyAtCallStep();
    await runJourneys(queue, T('2026-12-01T12:01:00Z'));
    const c = await call();
    const r = await onAnswered(
      testDb(),
      testJourneyDeps(),
      { callId: c.id, answeredBy: 'machine' },
      T('2026-12-01T12:01:10Z'),
    );
    expect(r).toEqual({ say: null, gather: false, hangup: true });
    expect(await call()).toMatchObject({
      status: 'voicemail',
      answered_by: 'machine',
      outcome: 'voicemail_hangup',
    });
    expect(await turns()).toHaveLength(0);
    expect(await task()).toMatchObject({ status: 'done', outcome: 'voicemail' });
  });

  it('"yes, text me the link" -> SMS with the cart link via the consent-gated outbox', async () => {
    const llm = new FakeLlm([
      '{"reply":"Perfect, texting you the link now. Goodbye!","action":"send_link","outcome":"will_complete"}',
    ]);
    const { c, deps } = await answered(llm);
    const r = await onSpeech(
      testDb(),
      queue,
      deps,
      { callId: c.id, text: 'yes text me the link' },
      T('2026-12-01T12:01:30Z'),
    );
    expect(r).toMatchObject({ hangup: true, gather: false });
    await runJourneys(queue, T('2026-12-01T12:02:00Z'));
    const sms = (await ownerQuery(`SELECT * FROM outbound_messages WHERE step = 'call_link'`))
      .rows[0];
    expect(sms).toMatchObject({ status: 'delivered', to_e164: PHONE });
    expect(sms.body).toMatch(/\/r\/[A-Za-z0-9]{12}/); // tracked link, never the raw URL
    expect(sms.body).not.toContain('shop.example');
    expect(await call()).toMatchObject({ outcome: 'link_sent', turns: 1 });
  });

  it("discount request -> the journey's single-use code by SMS (same code SMS 2 would reuse)", async () => {
    const llm = new FakeLlm([
      '{"reply":"I will text you a 10% code. Goodbye!","action":"send_discount","outcome":"will_complete"}',
    ]);
    const { c, deps } = await answered(llm);
    await onSpeech(
      testDb(),
      queue,
      deps,
      { callId: c.id, text: 'it is a bit expensive' },
      T('2026-12-01T12:01:30Z'),
    );
    await runJourneys(queue, T('2026-12-01T12:02:00Z'));
    const code = (await ownerQuery('SELECT code FROM discount_codes')).rows[0].code;
    const sms = (
      await ownerQuery(`SELECT body FROM outbound_messages WHERE step = 'call_discount'`)
    ).rows[0];
    expect(sms.body).toContain(code);
    await runJourneys(queue, T('2026-12-02T10:00:00Z'));
    expect((await ownerQuery('SELECT count(*)::int AS n FROM discount_codes')).rows[0].n).toBe(1);
  });

  it('"stop calling me" revokes voice consent (rule, no model)', async () => {
    const llm = new FakeLlm([]);
    const { c, deps } = await answered(llm);
    const r = await onSpeech(
      testDb(),
      queue,
      deps,
      { callId: c.id, text: 'please stop calling me' },
      T('2026-12-01T12:01:30Z'),
    );
    expect(r.hangup).toBe(true);
    expect(llm.prompts).toHaveLength(0);
    const ev = (
      await ownerQuery(
        `SELECT channel, action, source FROM consent_events WHERE source = 'voice_request'`,
      )
    ).rows;
    expect(ev).toEqual([{ channel: 'voice', action: 'revoked', source: 'voice_request' }]);
    expect(await call()).toMatchObject({ outcome: 'opted_out' });
  });

  it('asking for a person creates a human callback task', async () => {
    const { c, deps } = await answered(new FakeLlm([]));
    await onSpeech(
      testDb(),
      queue,
      deps,
      { callId: c.id, text: 'can I talk to a real person' },
      T('2026-12-01T12:01:30Z'),
    );
    expect(await task('human')).toMatchObject({ status: 'pending', reason: 'ai_handoff' });
    expect(await call()).toMatchObject({ outcome: 'handoff' });
  });

  it('card numbers are masked in the transcript and never sent to the model', async () => {
    const llm = new FakeLlm([]);
    const { c, deps } = await answered(llm);
    await onSpeech(
      testDb(),
      queue,
      deps,
      { callId: c.id, text: 'my card is 4111 1111 1111 1111' },
      T('2026-12-01T12:01:30Z'),
    );
    const t = await turns();
    expect(t[1]).toEqual({ speaker: 'customer', text: 'my card is [card number removed]' });
    expect(JSON.stringify(await ownerQuery('SELECT text FROM call_turns'))).not.toContain('4111');
    expect(llm.prompts).toHaveLength(0);
  });

  it('multi-turn conversation keeps history; silence twice ends the call', async () => {
    const llm = new FakeLlm([
      '{"reply":"It is the Runner shoe. Want the link?","action":"continue"}',
    ]);
    const { c, deps } = await answered(llm);
    const r1 = await onSpeech(
      testDb(),
      queue,
      deps,
      { callId: c.id, text: 'what was in my cart' },
      T('2026-12-01T12:01:30Z'),
    );
    expect(r1).toMatchObject({ gather: true, hangup: false });
    const r2 = await onSpeech(
      testDb(),
      queue,
      deps,
      { callId: c.id, text: '' },
      T('2026-12-01T12:01:40Z'),
    );
    expect(r2).toMatchObject({ gather: true });
    expect(r2.say).toMatch(/didn't catch/i);
    const r3 = await onSpeech(
      testDb(),
      queue,
      deps,
      { callId: c.id, text: '' },
      T('2026-12-01T12:01:50Z'),
    );
    expect(r3).toMatchObject({ hangup: true });
    expect(llm.prompts[0]!.messages.map((m) => m.role)).toEqual(['assistant', 'user']);
  });

  it('status callback completes the call; the AI task is marked done', async () => {
    const { c } = await answered();
    await onCallStatus(testDb(), { callId: c.id, status: 'completed' }, T('2026-12-01T12:03:00Z'));
    expect(await call()).toMatchObject({ status: 'completed' });
    expect(await task()).toMatchObject({ status: 'done' });
  });

  it('no answer is recorded on the task', async () => {
    await journeyAtCallStep();
    await runJourneys(queue, T('2026-12-01T12:01:00Z'));
    await onCallStatus(
      testDb(),
      { callId: (await call()).id, status: 'no-answer' },
      T('2026-12-01T12:02:00Z'),
    );
    expect(await call()).toMatchObject({ status: 'no_answer' });
    expect(await task()).toMatchObject({ status: 'done', outcome: 'no_answer' });
  });

  it('simulator API drives the same core, and the calls API returns the transcript', async () => {
    await journeyAtCallStep();
    await runJourneys(queue, T('2026-12-01T12:01:00Z'));
    const c = await call();
    const a = await app.inject({
      method: 'POST',
      url: `/api/v1/simulator/calls/${c.id}/answer`,
      headers: auth(),
      payload: { answeredBy: 'human' },
    });
    expect(a.json().say).toMatch(/automated assistant/);
    const s = await app.inject({
      method: 'POST',
      url: `/api/v1/simulator/calls/${c.id}/say`,
      headers: auth(),
      payload: { text: 'yes please send it' },
    });
    expect(s.statusCode).toBe(200);
    expect(s.json()).toMatchObject({ hangup: true });
    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/calls/${c.id}`,
      headers: auth(),
    });
    expect(detail.json().turns.map((t: { speaker: string }) => t.speaker)).toEqual([
      'agent',
      'customer',
      'agent',
    ]);
    expect(detail.json().call).toMatchObject({
      mode: 'ai',
      outcome: 'link_sent',
      phoneMasked: '+49*******678',
    });
    const list = await app.inject({ method: 'GET', url: '/api/v1/calls', headers: auth() });
    expect(list.json().calls).toHaveLength(1);
  });
});

describe('transcript retention (30 days)', () => {
  it('purges turns past expiry and keeps newer ones', async () => {
    await journeyAtCallStep();
    await runJourneys(queue, T('2026-12-01T12:01:00Z'));
    const c = await call();
    await onAnswered(
      testDb(),
      testJourneyDeps(),
      { callId: c.id, answeredBy: 'human' },
      T('2026-12-01T12:01:10Z'),
    );
    const exp = (await ownerQuery('SELECT expires_at, created_at FROM call_turns')).rows[0];
    expect(new Date(exp.expires_at).getTime() - new Date(exp.created_at).getTime()).toBe(
      30 * 86_400_000,
    );
    const { purgeTranscripts } = await import('../src/modules/voice/core.js');
    expect(
      await purgeTranscripts(
        testDb(),
        new Date(T('2026-12-01T12:01:10Z').getTime() + 29 * 86_400_000),
      ),
    ).toBe(0);
    expect(
      await purgeTranscripts(
        testDb(),
        new Date(T('2026-12-01T12:01:10Z').getTime() + 31 * 86_400_000),
      ),
    ).toBe(1);
    expect(await turns()).toHaveLength(0);
  });
});

describe('simulator fast-forward on a pending AI call', () => {
  it('dials now in simulated mode, skipping only the 30 min contact gap (consent still enforced)', async () => {
    await journeyAtCallStep();
    // an SMS 10 min before the (pinned) clock: the normal dialer would wait out the 30 min gap
    await ownerQuery(
      `UPDATE outbound_messages SET created_at = '2026-12-01T12:50:00Z', status = 'delivered'`,
    );
    const deferred = (await ownerQuery('SELECT id FROM call_tasks')).rows[0].id;
    const { placeAiCall } = await import('../src/modules/voice/core.js');
    await placeAiCall(
      testDb(),
      queue,
      testJourneyDeps(),
      { tenantId, taskId: deferred },
      T('2026-12-01T13:00:00Z'),
    );
    expect(await call()).toBeUndefined();
    const j = (await ownerQuery('SELECT id FROM recovery_journeys')).rows[0];
    const ff = await app.inject({
      method: 'POST',
      url: `/api/v1/simulator/journeys/${j.id}/fast-forward`,
      headers: auth(),
    });
    expect(ff.statusCode).toBe(202);
    expect(ff.json()).toMatchObject({ status: 'dialing' });
    expect((await call())?.mode).toBe('ai');
  });

  it('does not dial without voice consent even when fast-forwarded', async () => {
    await journeyAtCallStep();
    await ownerQuery(
      `INSERT INTO consent_events (tenant_id, phone_e164, channel, action, source, occurred_at) VALUES ($1, $2, 'voice', 'revoked', 'manual', '2026-12-01T12:30:00Z')`,
      [tenantId, PHONE],
    );
    const j = (await ownerQuery('SELECT id FROM recovery_journeys')).rows[0];
    await app.inject({
      method: 'POST',
      url: `/api/v1/simulator/journeys/${j.id}/fast-forward`,
      headers: auth(),
    });
    expect(await call()).toBeUndefined();
  });
});

describe('stale call sweeper (lost Twilio callback)', () => {
  const NOW = T('2026-12-01T13:00:00Z');
  const task = async () => (await ownerQuery('SELECT status, outcome FROM call_tasks')).rows[0];
  async function staleTwilioCall(status: string) {
    await journeyAtCallStep();
    await runJourneys(queue, T('2026-12-01T12:01:00Z'));
    const c = await call();
    await ownerQuery(
      `UPDATE calls SET provider = 'twilio', status = $2, updated_at = $3 WHERE id = $1`,
      [c.id, status, T('2026-12-01T12:02:00Z')],
    );
    await ownerQuery(`UPDATE call_tasks SET status = 'in_progress'`);
    return c.id as string;
  }

  it('closes a Twilio call that never connected after 30 min: call failed/error, task done, event logged', async () => {
    const { sweepStaleCalls } = await import('../src/modules/voice/core.js');
    await staleTwilioCall('ringing');
    expect(await sweepStaleCalls(testDb(), T('2026-12-01T12:20:00Z'))).toBe(0); // not stale yet
    expect(await sweepStaleCalls(testDb(), NOW)).toBe(1);
    expect(await call()).toMatchObject({ status: 'failed', outcome: 'error' });
    expect(await task()).toEqual({ status: 'done', outcome: 'failed' });
    expect(
      (
        await ownerQuery(
          `SELECT count(*)::int AS n FROM journey_events WHERE type = 'call_timed_out'`,
        )
      ).rows[0].n,
    ).toBe(1);
    expect(await sweepStaleCalls(testDb(), NOW)).toBe(0); // idempotent
  });

  it('a stalled conversation ends as "no decision"; simulated calls are never swept', async () => {
    const { sweepStaleCalls } = await import('../src/modules/voice/core.js');
    const id = await staleTwilioCall('in_progress');
    expect(await sweepStaleCalls(testDb(), NOW)).toBe(1);
    expect(await call()).toMatchObject({ status: 'completed', outcome: 'no_decision' });
    await ownerQuery(
      `UPDATE calls SET provider = 'simulated', status = 'ringing', outcome = NULL WHERE id = $1`,
      [id],
    );
    expect(await sweepStaleCalls(testDb(), T('2026-12-02T13:00:00Z'))).toBe(0);
  });

  it('repeated simulator presses (answer, hangup) do not add duplicate turns, events or messages', async () => {
    await journeyAtCallStep();
    await runJourneys(queue, T('2026-12-01T12:01:00Z'));
    const c = await call();
    const press = (path: string, payload?: unknown) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/simulator/calls/${c.id}/${path}`,
        headers: auth(),
        ...(payload ? { payload } : {}),
      });
    const counts = async () =>
      (
        await ownerQuery(`SELECT
          (SELECT count(*)::int FROM call_turns) AS turns,
          (SELECT count(*)::int FROM journey_events) AS events,
          (SELECT count(*)::int FROM outbound_messages) AS msgs`)
      ).rows[0];
    await press('answer', { answeredBy: 'human' });
    const afterAnswer = await counts();
    await press('answer', { answeredBy: 'human' });
    expect(await counts()).toEqual(afterAnswer);
    await press('hangup');
    const afterHangup = await counts();
    await press('hangup');
    await press('say', { text: 'yes please send it' }); // after hangup: nothing happens
    expect(await counts()).toEqual(afterHangup);
  });
});
