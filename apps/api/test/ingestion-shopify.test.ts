import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { checkout, order, shopifyWebhook } from './fixtures/shopify.js';
import {
  drain,
  insertShop,
  makeApp,
  ownerQuery,
  RecordingQueue,
  register,
  resetDb,
} from './helpers.js';

let app: FastifyInstance;
let queue: RecordingQueue;
let tenantId: string;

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
  tenantId = (await register(app)).body.user.tenantId;
  await insertShop(tenantId);
});

const events = () => ownerQuery('SELECT * FROM webhook_events ORDER BY received_at');
const checkouts = () => ownerQuery('SELECT * FROM checkouts ORDER BY external_id');
const orders = () => ownerQuery('SELECT * FROM orders ORDER BY external_id');

describe('POST /webhooks/shopify: verification and inbox', () => {
  it('accepts a valid webhook: 200, stored in inbox, job enqueued', async () => {
    const res = await shopifyWebhook(app, 'checkouts/create', checkout());
    expect(res.statusCode).toBe(200);
    const rows = (await events()).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenant_id: tenantId,
      source: 'shopify',
      topic: 'checkouts/create',
      status: 'pending',
    });
    expect(queue.jobs).toEqual([
      expect.objectContaining({ name: 'ingest.process', data: { eventId: rows[0].id, tenantId } }),
    ]);
  });

  it('rejects an invalid HMAC with 401 and stores nothing', async () => {
    const res = await shopifyWebhook(app, 'checkouts/create', checkout(), {
      secret: 'wrong-secret',
    });
    expect(res.statusCode).toBe(401);
    expect((await events()).rowCount).toBe(0);
  });

  it('rejects a missing HMAC with 401', async () => {
    expect(
      (await shopifyWebhook(app, 'checkouts/create', checkout(), { hmac: null })).statusCode,
    ).toBe(401);
  });

  it('rejects a body modified after signing', async () => {
    const good = await import('node:crypto').then((c) =>
      c
        .createHmac('sha256', 'shpss_test_app_secret')
        .update(JSON.stringify(checkout()))
        .digest('base64'),
    );
    const res = await shopifyWebhook(app, 'checkouts/create', checkout({ total_price: '0.01' }), {
      hmac: good,
    });
    expect(res.statusCode).toBe(401);
  });

  it('acks (200) but stores nothing for an unknown shop', async () => {
    const res = await shopifyWebhook(app, 'checkouts/create', checkout(), {
      shop: 'stranger.myshopify.com',
    });
    expect(res.statusCode).toBe(200);
    expect((await events()).rowCount).toBe(0);
  });

  it('rejects a bad shop domain header with 400', async () => {
    expect(
      (await shopifyWebhook(app, 'checkouts/create', checkout(), { shop: 'evil.com' })).statusCode,
    ).toBe(400);
  });

  it('rejects malformed JSON (even with valid HMAC) with 400', async () => {
    expect(
      (await shopifyWebhook(app, 'checkouts/create', null, { rawBody: '{nope' })).statusCode,
    ).toBe(400);
  });

  it('deduplicates by X-Shopify-Webhook-Id: one row, one job', async () => {
    await shopifyWebhook(app, 'checkouts/create', checkout(), { webhookId: 'dup-1' });
    const again = await shopifyWebhook(app, 'checkouts/create', checkout(), { webhookId: 'dup-1' });
    expect(again.statusCode).toBe(200);
    expect((await events()).rowCount).toBe(1);
    expect(queue.jobs).toHaveLength(1);
  });

  it('concurrent duplicate deliveries produce exactly one row', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        shopifyWebhook(app, 'checkouts/create', checkout(), { webhookId: 'race-1' }),
      ),
    );
    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    expect((await events()).rowCount).toBe(1);
  });

  it('webhook routes are not rate limited like the API', async () => {
    const limited = await makeApp({ RATE_LIMIT_GLOBAL_PER_MIN: '2' });
    const codes = [];
    for (let i = 0; i < 4; i++)
      codes.push((await shopifyWebhook(limited, 'checkouts/create', checkout())).statusCode);
    await limited.close();
    expect(codes).toEqual([200, 200, 200, 200]);
  });
});

describe('Shopify normalization', () => {
  it('normalizes a checkout: minor units, E.164 phone, lowercased email, customer row', async () => {
    await shopifyWebhook(app, 'checkouts/create', checkout());
    await drain(queue);
    const [c] = (await checkouts()).rows;
    expect(c).toMatchObject({
      external_id: 'tok_1001',
      status: 'open',
      email: 'jane@example.com',
      phone_e164: '+4915112345678',
      country_code: 'DE',
      currency: 'EUR',
      total_minor: '4999',
      recovery_url: expect.stringContaining('/recover'),
    });
    expect(c.line_items[0]).toMatchObject({ title: 'Runner', quantity: 1, unit_price_minor: 4999 });
    const cust = (await ownerQuery('SELECT * FROM customers')).rows;
    expect(cust).toHaveLength(1);
    expect(c.customer_id).toBe(cust[0].id);
    expect((await events()).rows[0].status).toBe('processed');
  });

  it('a newer update overwrites, an older update is ignored (out of order)', async () => {
    await shopifyWebhook(
      app,
      'checkouts/update',
      checkout({ updated_at: '2026-12-01T10:05:00Z', total_price: '60.00' }),
    );
    await shopifyWebhook(
      app,
      'checkouts/create',
      checkout({ updated_at: '2026-12-01T10:00:00Z', total_price: '49.99' }),
    );
    await drain(queue);
    expect((await checkouts()).rows[0].total_minor).toBe('6000');
    expect((await events()).rows.every((e) => e.status === 'processed')).toBe(true);
  });

  it('order before checkout: placeholder checkout is completed, then filled in, and stays completed', async () => {
    await shopifyWebhook(app, 'orders/create', order());
    await drain(queue);
    let [c] = (await checkouts()).rows;
    expect(c).toMatchObject({
      external_id: 'tok_1001',
      status: 'completed',
      source_updated_at: null,
    });
    await shopifyWebhook(app, 'checkouts/update', checkout());
    await drain(queue);
    [c] = (await checkouts()).rows;
    expect(c).toMatchObject({
      status: 'completed',
      total_minor: '4999',
      email: 'jane@example.com',
    });
    expect((await orders()).rows[0]).toMatchObject({
      external_id: '9001',
      checkout_external_id: 'tok_1001',
      total_minor: '4999',
    });
  });

  it('a completed checkout never reverts to open, even for a newer update', async () => {
    await shopifyWebhook(app, 'checkouts/create', checkout());
    await shopifyWebhook(app, 'orders/create', order());
    await drain(queue);
    await shopifyWebhook(app, 'checkouts/update', checkout({ updated_at: '2026-12-02T00:00:00Z' }));
    await drain(queue);
    expect((await checkouts()).rows[0].status).toBe('completed');
  });

  it('orders: newer financial status wins, older is ignored', async () => {
    await shopifyWebhook(
      app,
      'orders/paid',
      order({ financial_status: 'paid', updated_at: '2026-12-01T11:10:00Z' }),
    );
    await shopifyWebhook(
      app,
      'orders/create',
      order({ financial_status: 'pending', updated_at: '2026-12-01T11:00:00Z' }),
    );
    await drain(queue);
    expect((await orders()).rows).toHaveLength(1);
    expect((await orders()).rows[0].financial_status).toBe('paid');
  });

  it('same final state for every arrival order of create/update/order (6 permutations)', async () => {
    const msgs: [string, unknown][] = [
      ['checkouts/create', checkout({ updated_at: '2026-12-01T10:00:00Z', total_price: '10.00' })],
      ['checkouts/update', checkout({ updated_at: '2026-12-01T10:05:00Z', total_price: '20.00' })],
      ['orders/create', order({ total_price: '20.00' })],
    ];
    const perms = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ];
    const finals = [];
    for (const p of perms) {
      await ownerQuery('TRUNCATE orders, checkouts, customers, webhook_events CASCADE');
      for (const i of p) await shopifyWebhook(app, msgs[i]![0], msgs[i]![1]);
      await drain(queue);
      const c = (await checkouts()).rows[0];
      const o = (await orders()).rows[0];
      finals.push(
        JSON.stringify([
          c.status,
          c.total_minor,
          c.email,
          c.phone_e164,
          o.total_minor,
          o.checkout_external_id,
        ]),
      );
    }
    expect(new Set(finals).size).toBe(1);
    expect(JSON.parse(finals[0]!)).toEqual([
      'completed',
      '2000',
      'jane@example.com',
      '+4915112345678',
      '2000',
      'tok_1001',
    ]);
  });

  it('stores and ignores unknown topics', async () => {
    await shopifyWebhook(app, 'products/update', { id: 1 });
    await drain(queue);
    expect((await events()).rows[0].status).toBe('ignored');
  });

  it('app/uninstalled wipes the token; later non-privacy webhooks are dropped', async () => {
    await shopifyWebhook(app, 'app/uninstalled', { id: 1, myshopify_domain: 'acme.myshopify.com' });
    await drain(queue);
    const shop = (await ownerQuery('SELECT * FROM shopify_shops')).rows[0];
    expect(shop.uninstalled_at).not.toBeNull();
    expect(shop.access_token_enc).toBeNull();
    const before = (await events()).rowCount;
    expect((await shopifyWebhook(app, 'checkouts/create', checkout())).statusCode).toBe(200);
    expect((await events()).rowCount).toBe(before);
  });
});
