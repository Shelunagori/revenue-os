import type { FastifyInstance } from 'fastify';
import { signGeneric } from '../../src/modules/ingestion/signatures.js';

export async function createKey(app: FastifyInstance, accessToken: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/integrations/webhook-keys',
    headers: { authorization: `Bearer ${accessToken}` },
    payload: {},
  });
  return res.json() as { keyId: string; secret: string };
}

export function sendGeneric(
  app: FastifyInstance,
  key: { keyId: string; secret: string },
  event: unknown,
) {
  const body = JSON.stringify(event);
  const ts = Math.floor(Date.now() / 1000);
  return app.inject({
    method: 'POST',
    url: '/webhooks/generic',
    headers: {
      'content-type': 'application/json',
      'x-revos-key-id': key.keyId,
      'x-revos-timestamp': String(ts),
      'x-revos-signature': signGeneric(Buffer.from(body), key.secret, ts),
    },
    payload: body,
  });
}

let n = 0;
export const PHONE = '+4915112345678';

export function abandonedEvent(
  o: {
    checkoutId?: string;
    occurredAt?: string;
    phone?: string;
    email?: string;
    sms?: boolean | null;
    voice?: boolean | null;
    consentAt?: string;
    amountMinor?: number;
    customerId?: string;
    recoveryUrl?: string | null;
  } = {},
) {
  const consentAt = o.consentAt ?? o.occurredAt ?? '2026-12-01T10:00:00Z';
  const consent: Record<string, unknown> = {};
  if (o.sms !== null && o.sms !== undefined)
    consent.sms = { granted: o.sms, collected_at: consentAt };
  if (o.voice !== null && o.voice !== undefined)
    consent.voice = { granted: o.voice, collected_at: consentAt };
  return {
    id: `evt_${++n}_${Date.now()}`,
    type: 'abandoned_checkout',
    occurred_at: o.occurredAt ?? '2026-12-01T10:00:00Z',
    data: {
      checkout_id: o.checkoutId ?? 'chk_1',
      customer: {
        id: o.customerId ?? 'cust_1',
        email: o.email ?? 'max@example.com',
        phone: o.phone ?? PHONE,
        first_name: 'Max',
        country_code: 'DE',
        ...(Object.keys(consent).length ? { consent } : {}),
      },
      currency: 'EUR',
      amount_minor: o.amountMinor ?? 4999,
      items: [{ title: 'Bag', quantity: 1, unit_price_minor: o.amountMinor ?? 4999 }],
      ...(o.recoveryUrl === null
        ? {}
        : { recovery_url: o.recoveryUrl ?? 'https://shop.example/r/1' }),
    },
  };
}

export function saleEvent(o: {
  checkoutId?: string;
  occurredAt: string;
  discountCode?: string;
  amountMinor?: number;
}) {
  return {
    id: `evt_sale_${++n}`,
    type: 'sale',
    occurred_at: o.occurredAt,
    data: {
      order_id: `ord_${n}`,
      checkout_id: o.checkoutId ?? 'chk_1',
      customer: { id: 'cust_1', email: 'max@example.com' },
      currency: 'EUR',
      amount_minor: o.amountMinor ?? 4999,
      ...(o.discountCode ? { discount_code: o.discountCode } : {}),
    },
  };
}
