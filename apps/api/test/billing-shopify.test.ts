import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { encrypt } from '../src/lib/crypto.js';
import { checkout, order, shopifyWebhook } from './fixtures/shopify.js';
import {
  attest,
  ENCRYPTION_KEY,
  FakeShopifyClient,
  makeApp,
  ownerQuery,
  RecordingQueue,
  register,
  resetDb,
  runJourneys,
  seedFx,
  testJourneyDeps,
} from './helpers.js';

let app: FastifyInstance;
let queue: RecordingQueue;
let shopify: FakeShopifyClient;
let token: string;
let tenantId: string;
let userId: string;
const T = (iso: string) => new Date(iso);
const auth = () => ({ authorization: `Bearer ${token}` });

beforeAll(async () => {
  queue = new RecordingQueue();
  shopify = new FakeShopifyClient();
  app = await makeApp({}, { queue, shopify, clock: () => new Date('2026-12-01T13:00:00Z') });
});
afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  await resetDb();
  queue.jobs = [];
  shopify.charges = [];
  shopify.chargeStatus = {};
  shopify.tags = [];
  shopify.failTagging = false;
  await seedFx();
  const r = await register(app, 'owner@acme.test', 'Acme Store', { topup: false });
  token = r.body.accessToken;
  tenantId = r.body.user.tenantId;
  userId = r.body.user.id;
  await ownerQuery(
    `INSERT INTO shopify_shops (tenant_id, shop_domain, access_token_enc, scopes, webhooks_registered) VALUES ($1, 'acme.myshopify.com', $2, 'read_orders,write_orders,read_customers,write_discounts', true)`,
    [tenantId, encrypt('shpat_live', ENCRYPTION_KEY)],
  );
  await app.inject({
    method: 'PUT',
    url: '/api/v1/settings/journey',
    headers: auth(),
    payload: { holdoutPercent: 0, simulatedMode: false },
  });
});

const wallet = async () =>
  (await app.inject({ method: 'GET', url: '/api/v1/billing/wallet', headers: auth() })).json();
const run = async (...isos: string[]) => {
  for (const i of isos) await runJourneys(queue, T(i), testJourneyDeps({ shopify }));
};

describe('top-up on the Shopify bill (Billing API, test mode)', () => {
  async function startTopup(amount = 100) {
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/billing/topups',
      headers: auth(),
      payload: { amountMajor: amount },
    });
    expect(r.statusCode).toBe(201);
    return r.json() as { topupId: string; confirmationUrl: string; status: string };
  }

  it("creates a one-time test charge and returns Shopify's confirmation URL; nothing credited yet", async () => {
    const t = await startTopup(100);
    expect(t).toMatchObject({
      status: 'pending',
      confirmationUrl: 'https://acme.myshopify.com/admin/charges/1/confirm',
    });
    expect(shopify.charges[0]).toMatchObject({
      amount: '100.00',
      test: true,
      returnUrl: `http://localhost:3000/api/v1/billing/topups/${t.topupId}/return`,
    });
    expect((await wallet()).balanceMinor).toBe(0);
  });

  it('return URL verifies with Shopify (ACTIVE) and credits once; the webhook confirms idempotently', async () => {
    const t = await startTopup(250);
    shopify.chargeStatus['gid://shopify/AppPurchaseOneTime/1'] = 'ACTIVE';
    const r = await app.inject({
      method: 'GET',
      url: `/api/v1/billing/topups/${t.topupId}/return?charge_id=1`,
    });
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toBe('http://localhost:3000/dashboard?topup=ok');
    expect((await wallet()).balanceMinor).toBe(25000);
    await shopifyWebhook(app, 'app_purchases_one_time/update', {
      app_purchase_one_time: {
        admin_graphql_api_id: 'gid://shopify/AppPurchaseOneTime/1',
        status: 'ACTIVE',
        name: 'x',
      },
    });
    await run('2026-12-01T13:01:00Z');
    expect((await wallet()).balanceMinor).toBe(25000);
    expect(
      (await ownerQuery(`SELECT count(*)::int AS n FROM journal_entries WHERE kind = 'topup'`))
        .rows[0].n,
    ).toBe(1);
  });

  it('the webhook alone (lost return) also credits', async () => {
    await startTopup(50);
    shopify.chargeStatus['gid://shopify/AppPurchaseOneTime/1'] = 'ACTIVE';
    await shopifyWebhook(app, 'app_purchases_one_time/update', {
      app_purchase_one_time: {
        admin_graphql_api_id: 'gid://shopify/AppPurchaseOneTime/1',
        status: 'ACTIVE',
      },
    });
    await run('2026-12-01T13:01:00Z');
    expect((await wallet()).balanceMinor).toBe(5000);
  });

  it('a declined charge credits nothing; the return URL never trusts its own query string', async () => {
    const t = await startTopup(500);
    shopify.chargeStatus['gid://shopify/AppPurchaseOneTime/1'] = 'DECLINED';
    const r = await app.inject({
      method: 'GET',
      url: `/api/v1/billing/topups/${t.topupId}/return?charge_id=1&status=active`,
    });
    expect(r.headers.location).toBe('http://localhost:3000/dashboard?topup=declined');
    expect((await wallet()).balanceMinor).toBe(0);
    expect((await ownerQuery('SELECT status FROM topups')).rows[0].status).toBe('declined');
  });

  it('a Shopify merchant in live mode cannot use the simulated top-up', async () => {
    shopify.charges = [];
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/billing/topups',
      headers: auth(),
      payload: { amountMajor: 100, simulated: true },
    });
    expect(r.statusCode).toBe(400);
  });
});

describe('credited Shopify orders are tagged "revenue-os"; refunds/create reverses', () => {
  async function creditedShopifyOrder() {
    await ownerQuery(
      `INSERT INTO journal_entries (tenant_id, kind, idempotency_key, description) VALUES ($1, 'topup', 'seed', 'seed')`,
      [tenantId],
    ).catch(() => undefined);
    // fund via simulated path is not allowed for live Shopify merchants: switch to simulated mode to top up
    await app.inject({
      method: 'PUT',
      url: '/api/v1/settings/journey',
      headers: auth(),
      payload: { simulatedMode: true },
    });
    await app.inject({
      method: 'POST',
      url: '/api/v1/billing/topups',
      headers: auth(),
      payload: { amountMajor: 100, simulated: true },
    });
    await attest(tenantId, userId, '2026-11-01T00:00:00Z');
    await shopifyWebhook(
      app,
      'checkouts/create',
      checkout({
        customer: {
          id: 501,
          phone: '+4915112345678',
          sms_marketing_consent: {
            state: 'subscribed',
            consent_updated_at: '2026-12-01T09:59:00Z',
          },
        },
      }),
    );
    await run('2026-12-01T10:01:00Z', '2026-12-01T10:30:00Z');
    const body = (await ownerQuery(`SELECT body FROM outbound_messages`)).rows[0].body as string;
    const url = /https?:\/\/\S+\/r\/[A-Za-z0-9]{12}/.exec(body)![0];
    await app.inject({
      method: 'GET',
      url: new URL(url).pathname,
      headers: {
        'user-agent':
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148 Safari/604.1',
      },
    });
    await ownerQuery(`UPDATE link_clicks SET clicked_at = '2026-12-01T10:40:00Z'`);
    await shopifyWebhook(
      app,
      'orders/create',
      order({
        created_at: '2026-12-01T11:00:00Z',
        updated_at: '2026-12-01T11:00:00Z',
        total_price: '100.00',
      }),
    );
    await run('2026-12-01T11:01:00Z', '2026-12-01T11:02:00Z');
  }

  it('tags the order on Shopify after crediting', async () => {
    await creditedShopifyOrder();
    expect((await ownerQuery('SELECT status FROM credits')).rows[0].status).toBe('credited');
    expect(shopify.tags).toEqual([
      { shop: 'acme.myshopify.com', orderGid: 'gid://shopify/Order/9001', tags: ['revenue-os'] },
    ]);
    expect(
      (await ownerQuery('SELECT shopify_tagged_at FROM credits')).rows[0].shopify_tagged_at,
    ).not.toBeNull();
  });

  it('tagging failures are retried by the ticker', async () => {
    shopify.failTagging = true;
    await creditedShopifyOrder();
    expect(shopify.tags).toHaveLength(0);
    shopify.failTagging = false;
    await run('2026-12-01T11:05:00Z');
    expect(shopify.tags).toHaveLength(1);
  });

  it('refunds/create within 30 days reverses the fee proportionally', async () => {
    await creditedShopifyOrder();
    const fee = Number((await ownerQuery('SELECT fee_minor FROM credits')).rows[0].fee_minor);
    await shopifyWebhook(app, 'refunds/create', {
      id: 777,
      order_id: 9001,
      created_at: '2026-12-10T10:00:00Z',
      transactions: [{ kind: 'refund', status: 'success', amount: '25.00', currency: 'EUR' }],
    });
    await run('2026-12-10T10:01:00Z');
    expect(
      Number(
        (await ownerQuery('SELECT reversed_fee_minor FROM credits')).rows[0].reversed_fee_minor,
      ),
    ).toBe(Math.floor(fee / 4));
  });
});
