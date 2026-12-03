import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { collapseEvents } from '@revenue-os/shared';
import { sendMessage } from '../src/modules/messaging/send.js';
import { abandonedEvent, createKey, sendGeneric } from './fixtures/generic.js';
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

// 23:30 in Berlin (the fixture shopper's zone): quiet hours. Window opens 08:00Z.
const NIGHT = new Date('2026-12-01T22:30:00Z');
const OPENS = '2026-12-02T08:00:00.000Z';
let app: FastifyInstance;
let queue: RecordingQueue;
let token: string;
let key: { keyId: string; secret: string };
const auth = () => ({ authorization: `Bearer ${token}` });

beforeAll(async () => {
  queue = new RecordingQueue();
  app = await makeApp({}, { queue, clock: () => NIGHT });
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  await resetDb();
  queue.jobs = [];
  const r = await register(app);
  token = r.body.accessToken;
  key = await createKey(app, token);
  await app.inject({
    method: 'PUT',
    url: '/api/v1/settings/journey',
    headers: auth(),
    payload: { holdoutPercent: 0 },
  });
  await sendGeneric(app, key, abandonedEvent({ sms: true }));
  await runJourneys(queue, NIGHT);
});

const journeyId = async () =>
  (await ownerQuery('SELECT id FROM recovery_journeys')).rows[0].id as string;
const types = async () =>
  (await ownerQuery('SELECT type FROM journey_events ORDER BY id')).rows.map((r) => r.type);
const post = async (path: string) =>
  app.inject({ method: 'POST', url: `/api/v1${path}`, headers: auth() });

describe('fast-forward during quiet hours', () => {
  it('is blocked and audited per attempt, never "skipped ahead", one timeline row with a count', async () => {
    const id = await journeyId();
    for (let i = 0; i < 3; i++) {
      const res = await post(`/simulator/journeys/${id}/fast-forward`);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error.details?.opensAt ?? res.json().error.opensAt).toBe(OPENS);
      await runJourneys(queue, NIGHT);
    }
    const t = await types();
    expect(t).not.toContain('fast_forwarded');
    expect(t.filter((x) => x === 'deferred_quiet_hours')).toHaveLength(1);
    const audits = await ownerQuery(
      `SELECT actor_user_id, meta FROM audit_log WHERE action = 'simulator.fast_forward_blocked'`,
    );
    expect(audits.rows).toHaveLength(3);
    expect(audits.rows[0].actor_user_id).not.toBeNull();
    expect(audits.rows[0].meta.reason).toBe('quiet_hours');
    const d = await app.inject({ method: 'GET', url: `/api/v1/journeys/${id}`, headers: auth() });
    const blocked = d
      .json()
      .events.filter((e: { type: string }) => e.type === 'fast_forward_blocked');
    expect(blocked).toHaveLength(1);
    expect(blocked[0].count).toBe(3);
    expect((await ownerQuery('SELECT * FROM outbound_messages')).rows).toHaveLength(0);
  });

  it('the journey detail exposes when the next step opens, for the button warning', async () => {
    const id = await journeyId();
    const d = await app.inject({ method: 'GET', url: `/api/v1/journeys/${id}`, headers: auth() });
    expect(d.json().nextWindowOpensAt).toBe(OPENS);
  });
});

describe('Preview at 9:00 AM their time (demo only)', () => {
  it('runs the next step as if the shopper clock were at the window opening, simulated only', async () => {
    const id = await journeyId();
    const res = await post(`/simulator/journeys/${id}/preview-window`);
    expect(res.statusCode, res.body).toBe(202);
    const m = (await ownerQuery('SELECT status, provider FROM outbound_messages')).rows;
    expect(m).toEqual([{ status: 'delivered', provider: 'simulated' }]);
    expect(await types()).toContain('previewed_at_window');
  });

  it('is refused for a real (non-simulated) tenant', async () => {
    await app.inject({
      method: 'PUT',
      url: '/api/v1/settings/journey',
      headers: auth(),
      payload: { simulatedMode: false },
    });
    const res = await post(`/simulator/journeys/${await journeyId()}/preview-window`);
    expect(res.statusCode).toBe(409);
    expect((await ownerQuery('SELECT * FROM outbound_messages')).rows).toHaveLength(0);
  });

  it('a preview send never reaches a real provider, and real sends keep quiet hours', async () => {
    // Put one queued twilio message in place, then try the preview path on it.
    await post(`/simulator/journeys/${await journeyId()}/preview-window`);
    await ownerQuery(
      `UPDATE outbound_messages SET status = 'queued', provider = 'twilio', provider_message_id = NULL`,
    );
    const [{ id: tenantId }] = (await ownerQuery('SELECT id FROM tenants')).rows;
    const [{ id: messageId }] = (await ownerQuery('SELECT id FROM outbound_messages')).rows;
    const deps = testJourneyDeps();
    await sendMessage(testDb(), deps, { tenantId, messageId }, new Date(OPENS), {
      preview: true,
    });
    expect((await ownerQuery('SELECT status FROM outbound_messages')).rows[0].status).toBe(
      'queued',
    );
    // and the normal path at night still defers it
    await ownerQuery(`UPDATE outbound_messages SET provider = 'simulated'`);
    await sendMessage(testDb(), deps, { tenantId, messageId }, NIGHT);
    expect((await ownerQuery('SELECT status FROM outbound_messages')).rows[0].status).toBe(
      'queued',
    );
  });
});

describe('collapseEvents', () => {
  it('merges consecutive identical events into one row with a count', () => {
    const e = (id: number, type: string, detail = {}) => ({
      id,
      journeyId: '00000000-0000-0000-0000-000000000000',
      type,
      detail,
      createdAt: new Date(id * 1000).toISOString(),
    });
    const out = collapseEvents([
      e(1, 'a'),
      e(2, 'b', { until: 'x' }),
      e(3, 'b', { until: 'x' }),
      e(4, 'b', { until: 'y' }),
      e(5, 'a'),
    ]);
    expect(out.map((x) => [x.type, x.count ?? 1])).toEqual([
      ['a', 1],
      ['b', 2],
      ['b', 1],
      ['a', 1],
    ]);
    expect(out[1].createdAt).toBe(new Date(3000).toISOString()); // latest of the run
  });
});
