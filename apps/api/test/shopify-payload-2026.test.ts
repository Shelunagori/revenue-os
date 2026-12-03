import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  normalizeShopifyCheckout,
  normalizeShopifyOrder,
  normalizeShopifyRefund,
} from '../src/modules/ingestion/normalize.js';
import { checkout, order, realCheckout2026, shopifyWebhook } from './fixtures/shopify.js';
import {
  drain,
  insertShop,
  makeApp,
  ownerQuery,
  RecordingQueue,
  register,
  resetDb,
} from './helpers.js';

describe('Shopify 2026-10 checkout payload (real shape, fake values)', () => {
  it('uses `token` as the checkout id when `id` is absent', () => {
    const n = normalizeShopifyCheckout(realCheckout2026());
    expect(n.externalId).toBe('faketoken0000000000000000000001');
    expect(n.totalMinor).toBe(12000);
    expect(n.currency).toBe('USD');
    expect(n.lineItems).toEqual([
      { title: 'Fake Bike Helmet', quantity: 2, unit_price_minor: 6000, sku: 'FAKE-SKU-1' },
    ]);
    expect(n.phoneE164).toBeNull(); // protected data not granted: nothing to contact
    expect(n.countryCode).toBeNull(); // shipping_address is []
    expect(n.recoveryUrl).toMatch(/recover/);
  });

  it('prefers token over id when both are present (orders link by checkout_token)', () => {
    expect(normalizeShopifyCheckout(realCheckout2026({ id: 42 })).externalId).toBe(
      'faketoken0000000000000000000001',
    );
    expect(
      normalizeShopifyOrder(order({ checkout_id: 1, checkout_token: 'tokX' })).checkoutExternalId,
    ).toBe('tokX');
    expect(normalizeShopifyOrder(order({ checkout_token: null })).checkoutExternalId).toBe('1001');
  });

  it('errors name the source fields that were looked for', () => {
    expect(() => normalizeShopifyCheckout(realCheckout2026({ token: null }))).toThrow(
      'missing required field: checkout id (looked for: token, id)',
    );
    expect(() => normalizeShopifyCheckout(realCheckout2026({ total_price: null }))).toThrow(
      'missing required field: total (looked for: total_price)',
    );
    expect(() => normalizeShopifyOrder(order({ id: null }))).toThrow(
      'missing required field: order id (looked for: id)',
    );
    expect(() =>
      normalizeShopifyRefund({
        order_id: 1,
        created_at: '2026-12-01T10:00:00Z',
        transactions: [{ kind: 'refund', status: 'success', amount: '1.00', currency: 'USD' }],
      }),
    ).toThrow('missing required field: refund id (looked for: id)');
  });

  it('reads checkout SMS consent from buyer_accepts_sms_marketing (2026-10 name)', () => {
    const n = normalizeShopifyCheckout(
      realCheckout2026({ buyer_accepts_sms_marketing: true, sms_marketing_phone: '+14155550100' }),
    );
    expect(n.consents).toEqual([
      expect.objectContaining({ channel: 'sms', action: 'granted', phone: '+14155550100' }),
    ]);
  });
});

describe('ingestion + replay of the real payload shape', () => {
  let app: FastifyInstance;
  let tenantId: string;
  let token: string;
  let queue: RecordingQueue;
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
    tenantId = r.body.user.tenantId;
    token = r.body.accessToken;
    await insertShop(tenantId);
  });

  it('checkouts/create is processed and the order links to it by checkout_token', async () => {
    expect((await shopifyWebhook(app, 'checkouts/create', realCheckout2026())).statusCode).toBe(
      200,
    );
    await drain(queue);
    const ev = (await ownerQuery(`SELECT status, last_error FROM webhook_events`)).rows[0];
    expect(ev).toEqual({ status: 'processed', last_error: null });
    await shopifyWebhook(
      app,
      'orders/create',
      order({
        checkout_id: null,
        checkout_token: 'faketoken0000000000000000000001',
        currency: 'USD',
        total_price: '120.00',
      }),
    );
    await drain(queue);
    const c = (await ownerQuery(`SELECT external_id, status FROM checkouts`)).rows;
    expect(c).toEqual([{ external_id: 'faketoken0000000000000000000001', status: 'completed' }]);
  });

  it('a payload that failed under the old normalizer replays cleanly after the fix', async () => {
    await ownerQuery(
      `INSERT INTO webhook_events (tenant_id, source, topic, external_id, payload, status, attempts, last_error)
       VALUES ($1, 'shopify', 'checkouts/create', 'wh-old-1', $2, 'failed', 5, 'missing required field: id')`,
      [tenantId, JSON.stringify(realCheckout2026())],
    );
    const [{ id }] = (await ownerQuery(`SELECT id FROM webhook_events`)).rows;
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/ingestion/events/${id}/replay`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode, res.body).toBe(202);
    await drain(queue);
    const ev = (await ownerQuery(`SELECT status, attempts, last_error FROM webhook_events`))
      .rows[0];
    expect(ev.status).toBe('processed');
    expect(ev.last_error).toBeNull();
    expect((await ownerQuery(`SELECT count(*)::int AS n FROM checkouts`)).rows[0].n).toBe(1);
  });
});

describe('checkout number shown to people = Shopify `name`, token stays the key', () => {
  let app: FastifyInstance;
  let token: string;
  let queue: RecordingQueue;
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
    await insertShop(r.body.user.tenantId);
  });
  const api = async (url: string) =>
    (
      await app.inject({
        method: 'GET',
        url: `/api/v1${url}`,
        headers: { authorization: `Bearer ${token}` },
      })
    ).json();

  it('stores name, returns checkout.number without "#", searches by it, keeps token internal', async () => {
    await shopifyWebhook(app, 'checkouts/create', checkout({ name: '#1001' }));
    await drain(queue);
    expect((await ownerQuery(`SELECT external_id, display_name FROM checkouts`)).rows).toEqual([
      { external_id: 'tok_1001', display_name: '#1001' },
    ]);
    const list = await api('/journeys?range=90d');
    expect(list.items).toHaveLength(1);
    expect(list.items[0].checkout).toMatchObject({ externalId: 'tok_1001', number: '1001' });
    expect((await api('/journeys?range=90d&q=1001')).items).toHaveLength(1);
    const convos = await api('/conversations?range=90d');
    for (const c of convos.items ?? []) expect(c.checkoutNumber).toBe('1001');
  });

  it('falls back to the external id when Shopify sent no name', async () => {
    await shopifyWebhook(app, 'checkouts/create', checkout());
    await drain(queue);
    expect((await api('/journeys?range=90d')).items[0].checkout.number).toBe('tok_1001');
  });

  it('a later update without a name keeps the stored name', async () => {
    await shopifyWebhook(app, 'checkouts/create', checkout({ name: '#1001' }));
    await shopifyWebhook(app, 'checkouts/update', checkout({ updated_at: '2026-12-01T10:05:00Z' }));
    await drain(queue);
    expect((await ownerQuery(`SELECT display_name FROM checkouts`)).rows[0].display_name).toBe(
      '#1001',
    );
  });
});
