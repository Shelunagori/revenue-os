import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { encrypt } from '../src/lib/crypto.js';
import { checkout, order, shopifyWebhook } from './fixtures/shopify.js';
import {
  ENCRYPTION_KEY,
  FakeShopifyClient,
  makeApp,
  ownerQuery,
  RecordingQueue,
  register,
  resetDb,
  runJourneys,
  testJourneyDeps,
} from './helpers.js';

let app: FastifyInstance;
let queue: RecordingQueue;
let tenantId: string;
let shopify: FakeShopifyClient;
const T = (iso: string) => new Date(iso);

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
  shopify = new FakeShopifyClient();
  const r = await register(app);
  tenantId = r.body.user.tenantId;
  await app.inject({
    method: 'PUT',
    url: '/api/v1/settings/journey',
    headers: { authorization: `Bearer ${r.body.accessToken}` },
    payload: { holdoutPercent: 0 },
  });
  await ownerQuery(
    `INSERT INTO shopify_shops (tenant_id, shop_domain, access_token_enc, scopes, webhooks_registered) VALUES ($1, 'acme.myshopify.com', $2, 'read_orders,read_customers,write_discounts', true)`,
    [tenantId, encrypt('shpat_live', ENCRYPTION_KEY)],
  );
});

const consentedCheckout = (over: Record<string, unknown> = {}) =>
  checkout({
    customer: {
      id: 501,
      email: 'jane@example.com',
      phone: '+4915112345678',
      first_name: 'Jane',
      sms_marketing_consent: {
        state: 'subscribed',
        opt_in_level: 'single_opt_in',
        consent_updated_at: '2026-12-01T09:59:00Z',
      },
    },
    note_attributes: [{ name: 'revos_voice_consent', value: 'granted' }],
    ...over,
  });

const run = async (iso: string) => runJourneys(queue, T(iso), testJourneyDeps({ shopify }));

describe('Shopify-sourced journeys', () => {
  it('reads SMS consent from sms_marketing_consent (voice only via merchant attestation)', async () => {
    await shopifyWebhook(app, 'checkouts/create', consentedCheckout());
    await run('2026-12-01T10:01:00Z');
    const ledger = (
      await ownerQuery(
        `SELECT channel, action, source, occurred_at FROM consent_events ORDER BY channel`,
      )
    ).rows;
    expect(ledger).toEqual([
      {
        channel: 'sms',
        action: 'granted',
        source: 'shopify_sms_marketing',
        occurred_at: T('2026-12-01T09:59:00Z'),
      },
    ]);
  });

  it('records nothing when Shopify gives no consent timestamp (not provable)', async () => {
    await shopifyWebhook(
      app,
      'checkouts/create',
      checkout({
        customer: {
          id: 501,
          phone: '+4915112345678',
          sms_marketing_consent: { state: 'subscribed' },
        },
      }),
    );
    await run('2026-12-01T10:01:00Z');
    expect((await ownerQuery('SELECT count(*)::int AS n FROM consent_events')).rows[0].n).toBe(0);
  });

  it('SMS2 creates a real single-use Shopify discount; the order using it redeems it', async () => {
    await shopifyWebhook(app, 'checkouts/create', consentedCheckout());
    for (const t of [
      '2026-12-01T10:01:00Z',
      '2026-12-01T10:30:00Z',
      '2026-12-01T12:00:00Z',
      '2026-12-02T10:00:00Z',
    ])
      await run(t);
    const d = (await ownerQuery('SELECT * FROM discount_codes')).rows[0];
    expect(d).toMatchObject({
      provider: 'shopify',
      provider_ref: 'gid://shopify/DiscountCodeNode/1',
    });
    expect(shopify.discounts).toEqual([
      { shop: 'acme.myshopify.com', code: d.code, percent: 10, endsAt: '2026-12-04T10:00:00.000Z' },
    ]);
    const sms2 = (
      await ownerQuery(`SELECT body, status FROM outbound_messages WHERE step = 'sms2'`)
    ).rows[0];
    expect(sms2.status).toBe('delivered');
    expect(sms2.body).toContain(d.code);

    await shopifyWebhook(
      app,
      'orders/create',
      order({
        created_at: '2026-12-02T12:00:00Z',
        updated_at: '2026-12-02T12:00:00Z',
        discount_codes: [{ code: d.code.toLowerCase(), amount: '5.00', type: 'percentage' }],
      }),
    );
    await run('2026-12-02T12:01:00Z');
    expect((await ownerQuery('SELECT status FROM discount_codes')).rows[0].status).toBe('redeemed');
    expect((await ownerQuery('SELECT status FROM recovery_journeys')).rows[0].status).toBe(
      'recovered',
    );
    expect((await ownerQuery('SELECT discount_codes FROM orders')).rows[0].discount_codes).toEqual([
      d.code,
    ]);
  });

  it('a Shopify discount API failure keeps the message queued for retry (no SMS without the code)', async () => {
    shopify.createDiscountCode = async () => {
      throw new Error('shopify down');
    };
    await shopifyWebhook(app, 'checkouts/create', consentedCheckout());
    for (const t of ['2026-12-01T10:01:00Z', '2026-12-01T10:30:00Z', '2026-12-01T12:00:00Z'])
      await run(t);
    await expect(run('2026-12-02T10:00:00Z')).rejects.toThrow(/shopify down/);
    expect(
      (await ownerQuery(`SELECT status FROM outbound_messages WHERE step = 'sms2'`)).rows[0].status,
    ).toBe('queued');
  });

  it('a checkout webhook that arrives completed ends the journey', async () => {
    await shopifyWebhook(app, 'checkouts/create', consentedCheckout());
    await run('2026-12-01T10:01:00Z');
    await shopifyWebhook(
      app,
      'checkouts/update',
      consentedCheckout({
        updated_at: '2026-12-01T10:20:00Z',
        completed_at: '2026-12-01T10:20:00Z',
      }),
    );
    await run('2026-12-01T10:21:00Z');
    expect((await ownerQuery('SELECT status FROM recovery_journeys')).rows[0].status).toBe(
      'cancelled',
    );
  });
});
