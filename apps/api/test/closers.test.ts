import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import { abandonedEvent, createKey, PHONE, sendGeneric } from './fixtures/generic.js';
import { makeApp, ownerQuery, RecordingQueue, register, resetDb, runJourneys } from './helpers.js';

let app: FastifyInstance;
let queue: RecordingQueue;
let owner: string;
let tenantId: string;
const T = (iso: string) => new Date(iso);

beforeAll(async () => {
  queue = new RecordingQueue();
  // fixed "now" for closer actions so quiet-hours checks are deterministic
  app = await makeApp(
    { HUMAN_BRIDGE_ENABLED: 'true' },
    { queue, clock: () => new Date('2026-12-01T13:00:00Z') },
  );
});
afterAll(async () => {
  await app.close();
});

async function agentToken(email: string) {
  const id = randomUUID();
  await ownerQuery(
    `INSERT INTO users (id, tenant_id, email, password_hash, role) VALUES ($1, $2, $3, $4, 'agent')`,
    [id, tenantId, email, await argon2.hash('agent-password-1', { type: argon2.argon2id })],
  );
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email, password: 'agent-password-1' },
  });
  return { id, token: res.json().accessToken as string };
}

let taskId: string;
beforeEach(async () => {
  await resetDb();
  queue.jobs = [];
  const r = await register(app);
  owner = r.body.accessToken;
  tenantId = r.body.user.tenantId;
  await app.inject({
    method: 'PUT',
    url: '/api/v1/settings/journey',
    headers: { authorization: `Bearer ${owner}` },
    payload: { holdoutPercent: 0, humanThresholdMinor: 1000 },
  });
  const key = await createKey(app, owner);
  await sendGeneric(app, key, abandonedEvent({ sms: true, voice: true, amountMinor: 25000 }));
  for (const t of ['2026-12-01T10:01:00Z', '2026-12-01T10:30:00Z', '2026-12-01T12:00:00Z'])
    await runJourneys(queue, T(t));
  taskId = (await ownerQuery(`SELECT id FROM call_tasks WHERE target = 'human'`)).rows[0].id;
});

const post = (token: string, url: string, payload: Record<string, unknown> = {}) =>
  app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${token}` }, payload });

describe('human closer queue', () => {
  it('the queue masks phones; claiming reveals the full phone to the claimer only, audited', async () => {
    const a = await agentToken('closer1@acme.test');
    const q = await app.inject({
      method: 'GET',
      url: '/api/v1/human-queue',
      headers: { authorization: `Bearer ${a.token}` },
    });
    expect(q.json().items[0]).toMatchObject({
      id: taskId,
      phoneMasked: '+49*******678',
      claimedBy: null,
    });
    expect(JSON.stringify(q.json())).not.toContain(PHONE);
    const c = await post(a.token, `/api/v1/call-tasks/${taskId}/claim`);
    expect(c.statusCode).toBe(200);
    expect(c.json()).toMatchObject({
      phone: PHONE,
      cart: { totalMinor: 25000, currency: 'EUR' },
      consent: { voice: 'granted' },
    });
    const audit = (
      await ownerQuery(`SELECT action, meta FROM audit_log WHERE action = 'call_task.claimed'`)
    ).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].meta).toMatchObject({ phone_revealed: true });
  });

  it('two closers race for the same task: exactly one wins', async () => {
    const a = await agentToken('a@acme.test');
    const b = await agentToken('b@acme.test');
    const [ra, rb] = await Promise.all([
      post(a.token, `/api/v1/call-tasks/${taskId}/claim`),
      post(b.token, `/api/v1/call-tasks/${taskId}/claim`),
    ]);
    expect([ra.statusCode, rb.statusCode].sort()).toEqual([200, 409]);
  });

  it('claim is refused when the customer revoked voice consent', async () => {
    await ownerQuery(
      `INSERT INTO consent_events (tenant_id, phone_e164, channel, action, source, occurred_at) VALUES ($1, $2, 'voice', 'revoked', 'manual', '2026-12-01T12:30:00Z')`,
      [tenantId, PHONE],
    );
    const a = await agentToken('a@acme.test');
    const res = await post(a.token, `/api/v1/call-tasks/${taskId}/claim`);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toMatch(/consent/i);
  });

  it('only the claimer can record an outcome or release', async () => {
    const a = await agentToken('a@acme.test');
    const b = await agentToken('b@acme.test');
    await post(a.token, `/api/v1/call-tasks/${taskId}/claim`);
    expect(
      (await post(b.token, `/api/v1/call-tasks/${taskId}/outcome`, { outcome: 'reached_will_buy' }))
        .statusCode,
    ).toBe(403);
    expect((await post(b.token, `/api/v1/call-tasks/${taskId}/release`)).statusCode).toBe(403);
    expect((await post(a.token, `/api/v1/call-tasks/${taskId}/release`)).statusCode).toBe(204);
    expect(
      (await ownerQuery('SELECT status, assigned_user_id FROM call_tasks WHERE id = $1', [taskId]))
        .rows[0],
    ).toEqual({ status: 'pending', assigned_user_id: null });
  });

  it('do_not_call revokes voice consent and closes the task', async () => {
    const a = await agentToken('a@acme.test');
    await post(a.token, `/api/v1/call-tasks/${taskId}/claim`);
    const res = await post(a.token, `/api/v1/call-tasks/${taskId}/outcome`, {
      outcome: 'do_not_call',
      notes: 'asked not to be called',
    });
    expect(res.statusCode).toBe(200);
    expect(
      (await ownerQuery('SELECT status, outcome, notes FROM call_tasks WHERE id = $1', [taskId]))
        .rows[0],
    ).toEqual({
      status: 'done',
      outcome: 'do_not_call',
      notes: 'asked not to be called',
    });
    expect(
      (
        await ownerQuery(
          `SELECT channel, action, source FROM consent_events WHERE source = 'human_closer'`,
        )
      ).rows,
    ).toEqual([{ channel: 'voice', action: 'revoked', source: 'human_closer' }]);
    expect(
      (
        await ownerQuery(
          `SELECT count(*)::int AS n FROM journey_events WHERE type = 'human_outcome'`,
        )
      ).rows[0].n,
    ).toBe(1);
  });

  it('no_answer with retryAt reschedules inside the allowed window; at night it is refused', async () => {
    const a = await agentToken('a@acme.test');
    await post(a.token, `/api/v1/call-tasks/${taskId}/claim`);
    const night = await post(a.token, `/api/v1/call-tasks/${taskId}/outcome`, {
      outcome: 'no_answer',
      retryAt: '2026-12-01T22:00:00Z',
    });
    expect(night.statusCode).toBe(400);
    const ok = await post(a.token, `/api/v1/call-tasks/${taskId}/outcome`, {
      outcome: 'no_answer',
      retryAt: '2026-12-02T09:00:00Z',
    });
    expect(ok.statusCode).toBe(200);
    const t = (
      await ownerQuery(
        'SELECT status, assigned_user_id, not_before, attempts FROM call_tasks WHERE id = $1',
        [taskId],
      )
    ).rows[0];
    expect(t).toMatchObject({ status: 'pending', assigned_user_id: null, attempts: 1 });
    expect(t.not_before.toISOString()).toBe('2026-12-02T09:00:00.000Z');
  });

  it('bridge (flag on, simulated tenant): records a human_bridge call for the claimer', async () => {
    const a = await agentToken('a@acme.test');
    await post(a.token, `/api/v1/call-tasks/${taskId}/claim`);
    const res = await post(a.token, `/api/v1/call-tasks/${taskId}/bridge`, {
      agentPhone: '+4915199999999',
    });
    expect(res.statusCode).toBe(202);
    const c = (await ownerQuery(`SELECT mode, provider, agent_user_id, to_e164 FROM calls`))
      .rows[0];
    expect(c).toEqual({
      mode: 'human_bridge',
      provider: 'simulated',
      agent_user_id: a.id,
      to_e164: PHONE,
    });
  });

  it('bridge requires the claim', async () => {
    const a = await agentToken('a@acme.test');
    expect(
      (await post(a.token, `/api/v1/call-tasks/${taskId}/bridge`, { agentPhone: '+4915199999999' }))
        .statusCode,
    ).toBe(403);
  });
});

describe('bridge feature flag', () => {
  it('is off by default (409)', async () => {
    const off = await makeApp({}, { queue, clock: () => new Date('2026-12-01T13:00:00Z') });
    const r = await register(off, 'z@z.test', 'Tenant Z');
    const res = await off.inject({
      method: 'POST',
      url: `/api/v1/call-tasks/${randomUUID()}/bridge`,
      headers: { authorization: `Bearer ${r.body.accessToken}` },
      payload: { agentPhone: '+4915199999999' },
    });
    const features = await off.inject({
      method: 'GET',
      url: '/api/v1/settings/features',
      headers: { authorization: `Bearer ${r.body.accessToken}` },
    });
    await off.close();
    expect(res.statusCode).toBe(409);
    expect(features.json()).toMatchObject({ humanBridge: false });
  });
});
