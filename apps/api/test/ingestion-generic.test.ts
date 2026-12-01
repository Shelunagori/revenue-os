import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { signGeneric } from '../src/modules/ingestion/signatures.js';
import { processEvent } from '../src/modules/ingestion/processor.js';
import { sweepStuckEvents } from '../src/modules/ingestion/inbox.js';
import {
  drain,
  makeApp,
  ownerQuery,
  RecordingQueue,
  register,
  resetDb,
  testDb,
} from './helpers.js';

let app: FastifyInstance;
let queue: RecordingQueue;
let token: string;
let tenantId: string;
let key: { keyId: string; secret: string };

beforeAll(async () => {
  queue = new RecordingQueue();
  app = await makeApp({}, { queue });
});
afterAll(async () => {
  await app.close();
});

async function createKey(accessToken: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/integrations/webhook-keys',
    headers: { authorization: `Bearer ${accessToken}` },
    payload: { label: 'my store' },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as { keyId: string; secret: string };
}

beforeEach(async () => {
  await resetDb();
  queue.jobs = [];
  const r = await register(app);
  token = r.body.accessToken;
  tenantId = r.body.user.tenantId;
  key = await createKey(token);
});

const customer = {
  id: 'cust_1',
  email: 'max@example.com',
  phone: '+4915112345678',
  country_code: 'DE',
};
const abandoned = (over: Record<string, unknown> = {}) => ({
  id: 'evt_a1',
  type: 'abandoned_checkout',
  occurred_at: '2026-12-01T10:00:00Z',
  data: {
    checkout_id: 'chk_1',
    customer,
    currency: 'EUR',
    amount_minor: 4999,
    items: [{ title: 'Bag', quantity: 1, unit_price_minor: 4999 }],
    recovery_url: 'https://shop.example/r/1',
  },
  ...over,
});

function send(
  event: unknown,
  opts: { keyId?: string; secret?: string; ts?: number; sig?: string; raw?: string } = {},
) {
  const body = opts.raw ?? JSON.stringify(event);
  const ts = opts.ts ?? Math.floor(Date.now() / 1000);
  return app.inject({
    method: 'POST',
    url: '/webhooks/generic',
    headers: {
      'content-type': 'application/json',
      'x-revos-key-id': opts.keyId ?? key.keyId,
      'x-revos-timestamp': String(ts),
      'x-revos-signature':
        opts.sig ?? signGeneric(Buffer.from(body), opts.secret ?? key.secret, ts),
    },
    payload: body,
  });
}

const checkouts = () => ownerQuery('SELECT * FROM checkouts ORDER BY external_id');
const events = () => ownerQuery('SELECT * FROM webhook_events ORDER BY received_at');

describe('generic webhook keys', () => {
  it('returns the secret once; list never exposes it; stored encrypted', async () => {
    expect(key.keyId).toMatch(/^whk_[A-Za-z0-9]{16,}$/);
    expect(key.secret).toMatch(/^whsec_/);
    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/integrations',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(list.statusCode).toBe(200);
    expect(JSON.stringify(list.json())).not.toContain(key.secret);
    expect(list.json().webhookKeys[0]).toMatchObject({
      keyId: key.keyId,
      label: 'my store',
      revokedAt: null,
    });
    const db = (await ownerQuery('SELECT secret_enc FROM webhook_keys')).rows[0];
    expect(db.secret_enc).toMatch(/^v1:/);
    expect(db.secret_enc).not.toContain(key.secret);
  });

  it('only owner/admin can create keys', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/integrations/webhook-keys',
      payload: {},
    });
    expect(res.statusCode).toBe(401);
  });

  it('a revoked key is rejected', async () => {
    const rv = await app.inject({
      method: 'POST',
      url: `/api/v1/integrations/webhook-keys/${key.keyId}/revoke`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(rv.statusCode).toBe(204);
    expect((await send(abandoned())).statusCode).toBe(401);
  });

  it('cannot revoke another tenant key (404)', async () => {
    const other = await register(app, 'b@b.test', 'Tenant B');
    const rv = await app.inject({
      method: 'POST',
      url: `/api/v1/integrations/webhook-keys/${key.keyId}/revoke`,
      headers: { authorization: `Bearer ${other.body.accessToken}` },
    });
    expect(rv.statusCode).toBe(404);
  });
});

describe('POST /webhooks/generic', () => {
  it('accepts a signed abandoned_checkout (202) and normalizes it', async () => {
    const res = await send(abandoned());
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ status: 'accepted' });
    await drain(queue);
    expect((await checkouts()).rows[0]).toMatchObject({
      tenant_id: tenantId,
      source: 'generic',
      external_id: 'chk_1',
      status: 'abandoned',
      total_minor: '4999',
      email: 'max@example.com',
      phone_e164: '+4915112345678',
    });
  });

  it('rejects a bad signature, wrong secret, unknown key, stale timestamp (401)', async () => {
    expect((await send(abandoned(), { sig: 'v1=deadbeef' })).statusCode).toBe(401);
    expect((await send(abandoned(), { secret: 'whsec_wrong' })).statusCode).toBe(401);
    expect((await send(abandoned(), { keyId: 'whk_doesnotexist000000' })).statusCode).toBe(401);
    expect((await send(abandoned(), { ts: Math.floor(Date.now() / 1000) - 600 })).statusCode).toBe(
      401,
    );
    expect((await events()).rowCount).toBe(0);
  });

  it('rejects a schema-invalid event with 400 and details', async () => {
    const res = await send({ ...abandoned(), data: { ...abandoned().data, amount_minor: 49.99 } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details).toBeDefined();
  });

  it('deduplicates by event id (200 duplicate, one row)', async () => {
    await send(abandoned());
    const again = await send(abandoned());
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ status: 'duplicate' });
    expect((await events()).rowCount).toBe(1);
  });

  it('event ids are namespaced per tenant', async () => {
    const other = await register(app, 'b@b.test', 'Tenant B');
    const k2 = await createKey(other.body.accessToken);
    expect((await send(abandoned())).statusCode).toBe(202);
    expect((await send(abandoned(), { keyId: k2.keyId, secret: k2.secret })).statusCode).toBe(202);
    expect((await events()).rowCount).toBe(2);
  });

  it('declined_payment sets payment_declined with the reason', async () => {
    await send({
      id: 'evt_d1',
      type: 'declined_payment',
      occurred_at: '2026-12-01T10:01:00Z',
      data: {
        checkout_id: 'chk_1',
        customer,
        currency: 'EUR',
        amount_minor: 4999,
        decline_reason: 'insufficient_funds',
      },
    });
    await drain(queue);
    expect((await checkouts()).rows[0]).toMatchObject({
      status: 'payment_declined',
      decline_reason: 'insufficient_funds',
    });
  });

  it('sale creates an order and completes its checkout, even if it arrives first', async () => {
    await send({
      id: 'evt_s1',
      type: 'sale',
      occurred_at: '2026-12-01T11:00:00Z',
      data: {
        order_id: 'ord_1',
        checkout_id: 'chk_1',
        customer,
        currency: 'EUR',
        amount_minor: 4999,
      },
    });
    await send(abandoned());
    await drain(queue);
    expect((await checkouts()).rows[0]).toMatchObject({ status: 'completed', total_minor: '4999' });
    expect((await ownerQuery('SELECT * FROM orders')).rows[0]).toMatchObject({
      external_id: 'ord_1',
      total_minor: '4999',
    });
  });

  it('an older abandoned event does not overwrite a newer declined one', async () => {
    await send({
      id: 'evt_d1',
      type: 'declined_payment',
      occurred_at: '2026-12-01T10:05:00Z',
      data: { checkout_id: 'chk_1', customer, currency: 'EUR', amount_minor: 4999 },
    });
    await send(abandoned({ occurred_at: '2026-12-01T10:00:00Z' }));
    await drain(queue);
    expect((await checkouts()).rows[0].status).toBe('payment_declined');
  });
});

describe('processing: retries, failure state, sweeper', () => {
  it('a failing event records attempts + masked error, becomes failed after 5, and shows in the API', async () => {
    await send(abandoned());
    const [ev] = (await events()).rows;
    // Corrupt the stored payload so the processor throws (simulates a bug / bad data).
    await ownerQuery(
      `UPDATE webhook_events SET payload = '{"type":"abandoned_checkout","data":{"customer":{"email":"leak@example.com"}}}'`,
    );
    for (let i = 0; i < 5; i++) {
      await processEvent(testDb(), { eventId: ev.id, tenantId }).catch(() => undefined);
    }
    const after = (await events()).rows[0];
    expect(after.status).toBe('failed');
    expect(after.attempts).toBe(5);
    expect(after.last_error).toBeTruthy();
    expect(after.last_error).not.toContain('leak@example.com');
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/ingestion/events?status=failed',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().events).toHaveLength(1);
    expect(res.json().events[0]).toMatchObject({ id: ev.id, status: 'failed', attempts: 5 });
  });

  it('throws (so the queue retries) before the attempt limit', async () => {
    await send(abandoned());
    const [ev] = (await events()).rows;
    await ownerQuery(`UPDATE webhook_events SET payload = '{}'`);
    await expect(processEvent(testDb(), { eventId: ev.id, tenantId })).rejects.toThrow();
    expect((await events()).rows[0]).toMatchObject({ status: 'pending', attempts: 1 });
  });

  it('processing an already processed event is a no-op', async () => {
    await send(abandoned());
    await drain(queue);
    const [ev] = (await events()).rows;
    await processEvent(testDb(), { eventId: ev.id, tenantId });
    expect((await events()).rows[0]).toMatchObject({ status: 'processed', attempts: 1 });
  });

  it('events list is tenant-isolated', async () => {
    await send(abandoned());
    const other = await register(app, 'b@b.test', 'Tenant B');
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/ingestion/events',
      headers: { authorization: `Bearer ${other.body.accessToken}` },
    });
    expect(res.json().events).toHaveLength(0);
  });

  it('sweeper re-enqueues pending events whose job was lost', async () => {
    await send(abandoned());
    queue.jobs = []; // simulate: commit succeeded, enqueue lost (crash)
    await ownerQuery(`UPDATE webhook_events SET received_at = now() - interval '5 minutes'`);
    const n = await sweepStuckEvents(testDb(), queue);
    expect(n).toBe(1);
    await drain(queue);
    expect((await events()).rows[0].status).toBe('processed');
  });

  it('sweeper leaves fresh pending events alone', async () => {
    await send(abandoned());
    queue.jobs = [];
    expect(await sweepStuckEvents(testDb(), queue)).toBe(0);
  });
});
