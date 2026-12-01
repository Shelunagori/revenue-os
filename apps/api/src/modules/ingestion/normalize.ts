import type { GenericWebhookEvent } from '@revenue-os/shared';
import { toMinorUnits } from '../../lib/money.js';
import { normalizePhone } from '../../lib/pii.js';

export type Source = 'shopify' | 'generic';

export interface NormalizedCustomer {
  externalId: string;
  email: string | null;
  phoneE164: string | null;
  firstName: string | null;
  countryCode: string | null;
}

export interface NormalizedCheckout {
  source: Source;
  externalId: string;
  status: 'open' | 'abandoned' | 'payment_declined' | 'completed';
  customer: NormalizedCustomer | null;
  email: string | null;
  phoneE164: string | null;
  countryCode: string | null;
  currency: string | null;
  totalMinor: number | null;
  lineItems: { title: string; quantity: number; unit_price_minor: number; sku?: string }[];
  recoveryUrl: string | null;
  declineReason: string | null;
  sourceCreatedAt: string | null;
  sourceUpdatedAt: string;
  completedAt: string | null;
}

export interface NormalizedOrder {
  source: Source;
  externalId: string;
  checkoutExternalId: string | null;
  customer: NormalizedCustomer | null;
  email: string | null;
  phoneE164: string | null;
  currency: string;
  totalMinor: number;
  financialStatus: string | null;
  sourceCreatedAt: string | null;
  sourceUpdatedAt: string;
}

/* ------------------------------- Shopify -------------------------------- */
// Shopify payloads are large and loosely typed; we read only what we need and
// fail loudly (-> retry/failed state) if a required field is missing.

type Json = Record<string, unknown>;
const str = (v: unknown): string | null =>
  v === null || v === undefined || v === '' ? null : String(v);
const lower = (v: unknown) => str(v)?.toLowerCase() ?? null;
function required(v: unknown, name: string): string {
  const s = str(v);
  if (!s) throw new Error(`missing required field: ${name}`);
  return s;
}

function shopifyCustomer(p: Json, country: string | null): NormalizedCustomer | null {
  const c = p.customer as Json | undefined;
  if (!c?.id) return null;
  return {
    externalId: String(c.id),
    email: lower(c.email),
    phoneE164: normalizePhone(str(c.phone), country),
    firstName: str(c.first_name),
    countryCode: country,
  };
}

export function normalizeShopifyCheckout(p: Json): NormalizedCheckout {
  const currency = required(p.presentment_currency ?? p.currency, 'currency').toUpperCase();
  const ship = (p.shipping_address ?? p.billing_address ?? {}) as Json;
  const country = str(ship.country_code)?.toUpperCase() ?? null;
  const customer = shopifyCustomer(p, country);
  const phone =
    normalizePhone(str(p.phone), country) ??
    customer?.phoneE164 ??
    normalizePhone(str(ship.phone), country);
  const items = Array.isArray(p.line_items) ? (p.line_items as Json[]) : [];
  return {
    source: 'shopify',
    externalId: required(p.id, 'id'),
    status: p.completed_at ? 'completed' : 'open',
    customer,
    email: lower(p.email) ?? customer?.email ?? null,
    phoneE164: phone,
    countryCode: country,
    currency,
    totalMinor: toMinorUnits(required(p.total_price, 'total_price'), currency),
    lineItems: items.map((li) => ({
      title: String(li.title ?? ''),
      quantity: Number(li.quantity ?? 1),
      unit_price_minor: toMinorUnits(String(li.price ?? '0'), currency),
      ...(li.sku ? { sku: String(li.sku) } : {}),
    })),
    recoveryUrl: str(p.abandoned_checkout_url),
    declineReason: null,
    sourceCreatedAt: str(p.created_at),
    sourceUpdatedAt: required(p.updated_at ?? p.created_at, 'updated_at'),
    completedAt: str(p.completed_at),
  };
}

export function normalizeShopifyOrder(p: Json): NormalizedOrder {
  const currency = required(p.presentment_currency ?? p.currency, 'currency').toUpperCase();
  const ship = (p.shipping_address ?? p.billing_address ?? {}) as Json;
  const country = str(ship.country_code)?.toUpperCase() ?? null;
  const customer = shopifyCustomer(p, country);
  return {
    source: 'shopify',
    externalId: required(p.id, 'id'),
    checkoutExternalId: str(p.checkout_id),
    customer,
    email: lower(p.email) ?? customer?.email ?? null,
    phoneE164: normalizePhone(str(p.phone), country) ?? customer?.phoneE164 ?? null,
    currency,
    totalMinor: toMinorUnits(required(p.total_price, 'total_price'), currency),
    financialStatus: str(p.financial_status),
    sourceCreatedAt: str(p.created_at),
    sourceUpdatedAt: required(p.updated_at ?? p.created_at, 'updated_at'),
  };
}

/* ------------------------------- Generic -------------------------------- */

function genericCustomer(c: GenericWebhookEvent['data']['customer']): NormalizedCustomer {
  const phone = normalizePhone(c.phone, c.country_code);
  return {
    // Without a platform id, identify the person by contact (stable per tenant).
    externalId: c.id ?? (c.email ? `email:${c.email}` : `phone:${phone ?? c.phone}`),
    email: c.email ?? null,
    phoneE164: phone,
    firstName: c.first_name ?? null,
    countryCode: c.country_code ?? null,
  };
}

export function normalizeGeneric(e: GenericWebhookEvent): {
  checkout?: NormalizedCheckout;
  order?: NormalizedOrder;
} {
  const customer = genericCustomer(e.data.customer);
  if (e.type === 'sale') {
    return {
      order: {
        source: 'generic',
        externalId: e.data.order_id,
        checkoutExternalId: e.data.checkout_id ?? null,
        customer,
        email: customer.email,
        phoneE164: customer.phoneE164,
        currency: e.data.currency,
        totalMinor: e.data.amount_minor,
        financialStatus: 'paid',
        sourceCreatedAt: e.occurred_at,
        sourceUpdatedAt: e.occurred_at,
      },
    };
  }
  return {
    checkout: {
      source: 'generic',
      externalId: e.data.checkout_id,
      status: e.type === 'abandoned_checkout' ? 'abandoned' : 'payment_declined',
      customer,
      email: customer.email,
      phoneE164: customer.phoneE164,
      countryCode: customer.countryCode,
      currency: e.data.currency,
      totalMinor: e.data.amount_minor,
      lineItems: e.type === 'abandoned_checkout' ? e.data.items : [],
      recoveryUrl: e.data.recovery_url ?? null,
      declineReason: e.type === 'declined_payment' ? (e.data.decline_reason ?? null) : null,
      sourceCreatedAt: e.occurred_at,
      sourceUpdatedAt: e.occurred_at,
      completedAt: null,
    },
  };
}
