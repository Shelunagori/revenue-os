import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { SHOPIFY_API_SECRET } from '../helpers.js';

let seq = 0;
export function shopifyWebhook(
  app: FastifyInstance,
  topic: string,
  payload: unknown,
  opts: {
    shop?: string;
    webhookId?: string;
    secret?: string;
    hmac?: string | null;
    triggeredAt?: string;
    rawBody?: string;
  } = {},
) {
  const body = opts.rawBody ?? JSON.stringify(payload);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-shopify-topic': topic,
    'x-shopify-shop-domain': opts.shop ?? 'acme.myshopify.com',
    'x-shopify-webhook-id': opts.webhookId ?? `wh-${Date.now()}-${++seq}`,
    'x-shopify-triggered-at': opts.triggeredAt ?? new Date().toISOString(),
    'x-shopify-api-version': '2026-10',
  };
  if (opts.hmac !== null) {
    headers['x-shopify-hmac-sha256'] =
      opts.hmac ??
      createHmac('sha256', opts.secret ?? SHOPIFY_API_SECRET)
        .update(body)
        .digest('base64');
  }
  return app.inject({ method: 'POST', url: '/webhooks/shopify', headers, payload: body });
}

export const checkout = (over: Record<string, unknown> = {}) => ({
  id: 1001,
  token: 'tok_1001',
  email: 'Jane@Example.com',
  phone: null,
  created_at: '2026-12-01T10:00:00Z',
  updated_at: '2026-12-01T10:00:00Z',
  completed_at: null,
  abandoned_checkout_url: 'https://acme.myshopify.com/123/checkouts/abc/recover',
  total_price: '49.99',
  currency: 'EUR',
  line_items: [{ title: 'Runner', quantity: 1, price: '49.99', variant_id: 77, sku: 'RUN-1' }],
  customer: { id: 501, email: 'jane@example.com', phone: '+4915112345678', first_name: 'Jane' },
  shipping_address: { country_code: 'DE', phone: '015112345678' },
  ...over,
});

export const order = (over: Record<string, unknown> = {}) => ({
  id: 9001,
  checkout_id: 1001,
  checkout_token: 'tok_1001',
  email: 'jane@example.com',
  phone: null,
  total_price: '49.99',
  currency: 'EUR',
  financial_status: 'pending',
  created_at: '2026-12-01T11:00:00Z',
  updated_at: '2026-12-01T11:00:00Z',
  customer: { id: 501, email: 'jane@example.com', phone: '+4915112345678', first_name: 'Jane' },
  ...over,
});

/**
 * checkouts/create exactly as coral-way-cycles sent it on API 2026-10 (key structure read
 * from the stored payload; EVERY value here is fake). No `id`, no `customer`, no
 * admin_graphql_api_id; email/phone null; shipping_address an empty array (protected
 * customer data not granted); SMS consent flag is `buyer_accepts_sms_marketing`.
 */
export const realCheckout2026 = (over: Record<string, unknown> = {}) => ({
  abandoned_checkout_url: 'https://fake-shop.myshopify.com/1/checkouts/ac/fake/recover?key=fake',
  buyer_accepts_marketing: false,
  buyer_accepts_sms_marketing: false,
  cart_token: 'fakecarttoken0001',
  closed_at: null,
  completed_at: null,
  created_at: '2026-12-01T10:00:00Z',
  currency: 'USD',
  customer_locale: 'en-US',
  device_id: null,
  discount_codes: [],
  email: null,
  gateway: null,
  landing_site: '/',
  line_items: [
    {
      applied_discounts: [],
      compare_at_price: null,
      destination_location_id: null,
      fulfillment_service: 'manual',
      gift_card: false,
      grams: 1000,
      key: 'fakekey0001',
      line_price: '120.00',
      origin_location_id: null,
      parent_relationship: null,
      presentment_title: 'Fake Bike Helmet',
      presentment_variant_title: 'M',
      price: '60.00',
      product_id: 111111,
      properties: {},
      quantity: 2,
      rank: null,
      requires_shipping: true,
      sku: 'FAKE-SKU-1',
      tax_lines: [],
      taxable: true,
      title: 'Fake Bike Helmet',
      unit_price_measurement: {
        measured_type: null,
        quantity_unit: null,
        quantity_value: null,
        reference_unit: null,
        reference_value: null,
      },
      user_id: null,
      variant_id: 222222,
      variant_price: '60.00',
      variant_title: 'M',
      vendor: 'Fake Vendor',
    },
  ],
  location_id: null,
  name: '#fake1001',
  note: '',
  note_attributes: [],
  phone: null,
  presentment_currency: 'USD',
  referring_site: '',
  shipping_address: [],
  shipping_lines: [],
  sms_marketing_phone: null,
  source: null,
  source_identifier: null,
  source_name: 'web',
  source_url: null,
  subtotal_price: '120.00',
  tax_lines: [],
  taxes_included: false,
  token: 'faketoken0000000000000000000001',
  total_discounts: '0.00',
  total_duties: '0.00',
  total_line_items_price: '120.00',
  total_price: '120.00',
  total_tax: '0.00',
  total_weight: 2000,
  updated_at: '2026-12-01T10:00:00Z',
  user_id: null,
  ...over,
});
