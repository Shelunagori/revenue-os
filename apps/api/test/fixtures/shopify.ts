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
