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
let otherTenant: string;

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
  otherTenant = (await register(app, 'b@b.test', 'Tenant B')).body.user.tenantId;
  await insertShop(tenantId, 'acme.myshopify.com');
  await insertShop(otherTenant, 'other.myshopify.com');
  // Jane (customer 501) and Bob (502) in acme; Jane-lookalike in the other tenant.
  await shopifyWebhook(app, 'checkouts/create', checkout());
  await shopifyWebhook(app, 'orders/create', order());
  await shopifyWebhook(
    app,
    'checkouts/create',
    checkout({
      id: 2002,
      token: 'tok_2002',
      email: 'bob@example.com',
      customer: { id: 502, email: 'bob@example.com', phone: '+12025550123' },
    }),
  );
  await shopifyWebhook(app, 'checkouts/create', checkout(), { shop: 'other.myshopify.com' });
  await drain(queue);
});

const redactJane = {
  shop_id: 1,
  shop_domain: 'acme.myshopify.com',
  customer: { id: 501, email: 'jane@example.com', phone: '+4915112345678' },
  orders_to_redact: [9001],
};

describe('Shopify mandatory privacy webhooks', () => {
  it('reject a bad HMAC with 401 (Shopify app review requirement)', async () => {
    for (const topic of ['customers/data_request', 'customers/redact', 'shop/redact']) {
      expect(
        (await shopifyWebhook(app, topic, redactJane, { secret: 'nope' })).statusCode,
        topic,
      ).toBe(401);
    }
  });

  it('customers/data_request records a pending request with what we hold, no raw PII stored', async () => {
    const res = await shopifyWebhook(app, 'customers/data_request', {
      shop_domain: 'acme.myshopify.com',
      customer: { id: 501, email: 'jane@example.com', phone: '+4915112345678' },
      orders_requested: [9001],
      data_request: { id: 77 },
    });
    expect(res.statusCode).toBe(200);
    await drain(queue);
    const [pr] = (await ownerQuery('SELECT * FROM privacy_requests')).rows;
    expect(pr).toMatchObject({
      tenant_id: tenantId,
      kind: 'customer_data_request',
      status: 'pending',
    });
    expect(pr.subject).toEqual({
      customer_id: '501',
      data_request_id: '77',
      orders_requested: ['9001'],
    });
    expect(pr.result).toMatchObject({ customers: 1, checkouts: 1, orders: 1 });
    expect(JSON.stringify(pr)).not.toContain('jane@example.com');
    const ev = (
      await ownerQuery(`SELECT payload FROM webhook_events WHERE topic = 'customers/data_request'`)
    ).rows[0];
    expect(JSON.stringify(ev.payload)).not.toContain('jane@example.com');
  });

  it('customers/redact erases the customer PII but keeps order money for accounting', async () => {
    await shopifyWebhook(app, 'customers/redact', redactJane);
    await drain(queue);
    expect(
      (
        await ownerQuery(`SELECT * FROM customers WHERE tenant_id = $1 AND external_id = '501'`, [
          tenantId,
        ])
      ).rowCount,
    ).toBe(0);
    const c = (
      await ownerQuery(
        `SELECT * FROM checkouts WHERE tenant_id = $1 AND external_id = 'tok_1001'`,
        [tenantId],
      )
    ).rows[0];
    expect(c).toMatchObject({
      email: null,
      phone_e164: null,
      recovery_url: null,
      total_minor: '4999',
    });
    const o = (await ownerQuery(`SELECT * FROM orders WHERE tenant_id = $1`, [tenantId])).rows[0];
    expect(o).toMatchObject({ email: null, phone_e164: null, total_minor: '4999' });
    // Inbox payloads that mentioned Jane are scrubbed.
    const leaks = await ownerQuery(
      `SELECT id FROM webhook_events WHERE tenant_id = $1 AND payload::text ILIKE '%jane@example.com%'`,
      [tenantId],
    );
    expect(leaks.rowCount).toBe(0);
    // Bob untouched, other tenant untouched.
    expect(
      (await ownerQuery(`SELECT email FROM checkouts WHERE external_id = 'tok_2002'`)).rows[0]
        .email,
    ).toBe('bob@example.com');
    expect(
      (await ownerQuery(`SELECT email FROM checkouts WHERE tenant_id = $1`, [otherTenant])).rows[0]
        .email,
    ).toBe('jane@example.com');
    const pr = (await ownerQuery('SELECT * FROM privacy_requests')).rows[0];
    expect(pr).toMatchObject({ kind: 'customer_redact', status: 'completed' });
  });

  it('shop/redact deletes all Shopify data for that shop tenant only, keeps generic data', async () => {
    await ownerQuery(
      `INSERT INTO checkouts (tenant_id, source, external_id, status, email) VALUES ($1, 'generic', 'g1', 'abandoned', 'g@example.com')`,
      [tenantId],
    );
    await shopifyWebhook(app, 'shop/redact', { shop_id: 1, shop_domain: 'acme.myshopify.com' });
    await drain(queue);
    const counts = await ownerQuery(
      `SELECT (SELECT count(*) FROM checkouts WHERE tenant_id = $1 AND source = 'shopify')::int AS c,
              (SELECT count(*) FROM orders WHERE tenant_id = $1 AND source = 'shopify')::int AS o,
              (SELECT count(*) FROM customers WHERE tenant_id = $1 AND source = 'shopify')::int AS cu,
              (SELECT count(*) FROM webhook_events WHERE tenant_id = $1 AND source = 'shopify' AND topic <> 'shop/redact')::int AS e,
              (SELECT count(*) FROM checkouts WHERE tenant_id = $1 AND source = 'generic')::int AS g`,
      [tenantId],
    );
    expect(counts.rows[0]).toEqual({ c: 0, o: 0, cu: 0, e: 0, g: 1 });
    expect(
      (
        await ownerQuery(`SELECT access_token_enc FROM shopify_shops WHERE tenant_id = $1`, [
          tenantId,
        ])
      ).rows[0].access_token_enc,
    ).toBeNull();
    expect(
      (
        await ownerQuery(`SELECT count(*)::int AS n FROM checkouts WHERE tenant_id = $1`, [
          otherTenant,
        ])
      ).rows[0].n,
    ).toBe(1);
    expect((await ownerQuery('SELECT kind, status FROM privacy_requests')).rows[0]).toEqual({
      kind: 'shop_redact',
      status: 'completed',
    });
  });

  it('privacy webhooks are still accepted after the app is uninstalled', async () => {
    await ownerQuery(
      `UPDATE shopify_shops SET uninstalled_at = now(), access_token_enc = NULL WHERE tenant_id = $1`,
      [tenantId],
    );
    await shopifyWebhook(app, 'shop/redact', { shop_id: 1, shop_domain: 'acme.myshopify.com' });
    await drain(queue);
    expect(
      (
        await ownerQuery(
          `SELECT count(*)::int AS n FROM checkouts WHERE tenant_id = $1 AND source='shopify'`,
          [tenantId],
        )
      ).rows[0].n,
    ).toBe(0);
  });

  it('customers/redact works with only an email (no customer id) and is a no-op for strangers', async () => {
    await shopifyWebhook(app, 'customers/redact', {
      shop_domain: 'acme.myshopify.com',
      customer: { email: 'BOB@example.com' },
    });
    await shopifyWebhook(app, 'customers/redact', {
      shop_domain: 'acme.myshopify.com',
      customer: { email: 'nobody@example.com' },
    });
    await drain(queue);
    expect(
      (await ownerQuery(`SELECT email FROM checkouts WHERE external_id = 'tok_2002'`)).rows[0]
        .email,
    ).toBeNull();
    expect(
      (
        await ownerQuery(
          `SELECT email FROM checkouts WHERE tenant_id = $1 AND external_id = 'tok_1001'`,
          [tenantId],
        )
      ).rows[0].email,
    ).toBe('jane@example.com');
    const reqs = (await ownerQuery(`SELECT result FROM privacy_requests ORDER BY created_at`)).rows;
    expect(reqs).toHaveLength(2);
    expect(reqs[1].result).toMatchObject({
      customers_deleted: 0,
      checkouts_redacted: 0,
      orders_redacted: 0,
    });
  });

  it('customers/data_request with an empty customer still records a request', async () => {
    await shopifyWebhook(app, 'customers/data_request', { shop_domain: 'acme.myshopify.com' });
    await drain(queue);
    const [pr] = (await ownerQuery('SELECT * FROM privacy_requests')).rows;
    expect(pr.subject).toEqual({ customer_id: null, data_request_id: null, orders_requested: [] });
  });
});
