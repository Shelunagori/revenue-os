import type { GenericWebhookEvent } from '@revenue-os/shared';
import { toMinorUnits } from '../../lib/money.js';
import { normalizePhone } from '../../lib/pii.js';
import type { ConsentInput } from '../compliance/consent.js';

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
  provinceCode: string | null;
  consents: ConsentInput[];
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
  discountCodes: string[];
  consents: ConsentInput[];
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

/**
 * Shopify consent signals (ADR-0020):
 *  - customer.sms_marketing_consent {state, consent_updated_at}: SMS, dated by Shopify.
 *  - checkout buyer_accepts_sms + sms_marketing_phone: SMS ticked at checkout.
 *  Voice is never read from Shopify directly: it is implied by SMS marketing
 *  consent only when the merchant has attested (see compliance/consent.ts, ADR-0020).
 * Without a timestamp from the source we record nothing: consent must be provable.
 */
function shopifyConsents(p: Json, phone: string | null, country: string | null): ConsentInput[] {
  const out: ConsentInput[] = [];
  const c = (p.customer ?? {}) as Json;
  const smc = c.sms_marketing_consent as Json | undefined;
  const smsPhone = normalizePhone(str(c.phone), country) ?? phone;
  if (smc && smsPhone && str(smc.consent_updated_at)) {
    const state = str(smc.state);
    const action = state === 'subscribed' ? 'granted' : state === 'unsubscribed' ? 'revoked' : null;
    if (action) {
      out.push({
        phone: smsPhone,
        channel: 'sms',
        action,
        source: 'shopify_sms_marketing',
        occurredAt: str(smc.consent_updated_at)!,
        evidence: {
          opt_in_level: str(smc.opt_in_level),
          collected_from: str(smc.consent_collected_from),
        },
      });
    }
  }
  const updatedAt = str(p.updated_at);
  const checkoutSmsPhone = normalizePhone(str(p.sms_marketing_phone), country);
  if (p.buyer_accepts_sms === true && checkoutSmsPhone && updatedAt) {
    out.push({
      phone: checkoutSmsPhone,
      channel: 'sms',
      action: 'granted',
      source: 'shopify_sms_marketing',
      occurredAt: updatedAt,
      evidence: { field: 'buyer_accepts_sms' },
    });
  }
  return out;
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
    provinceCode: str(ship.province_code)?.toUpperCase() ?? null,
    consents: shopifyConsents(p, phone, country),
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
  const phone = normalizePhone(str(p.phone), country) ?? customer?.phoneE164 ?? null;
  const codes = Array.isArray(p.discount_codes)
    ? (p.discount_codes as Json[]).map((d) => str(d.code)).filter((c): c is string => !!c)
    : [];
  return {
    source: 'shopify',
    externalId: required(p.id, 'id'),
    checkoutExternalId: str(p.checkout_id),
    customer,
    email: lower(p.email) ?? customer?.email ?? null,
    phoneE164: phone,
    currency,
    totalMinor: toMinorUnits(required(p.total_price, 'total_price'), currency),
    financialStatus: str(p.financial_status),
    discountCodes: codes.map((c) => c.toUpperCase()),
    consents: shopifyConsents(p, phone, country),
    sourceCreatedAt: str(p.created_at),
    sourceUpdatedAt: required(p.updated_at ?? p.created_at, 'updated_at'),
  };
}

/* ------------------------------- Generic -------------------------------- */

type GenericCustomerInput = Extract<GenericWebhookEvent, { type: 'sale' }>['data']['customer'];

function genericConsents(c: GenericCustomerInput): ConsentInput[] {
  const phone = normalizePhone(c.phone, c.country_code);
  if (!phone || !c.consent) return [];
  return (['sms', 'voice'] as const).flatMap((channel) => {
    const v = c.consent?.[channel];
    if (!v) return [];
    return [
      {
        phone,
        channel,
        action: v.granted ? ('granted' as const) : ('revoked' as const),
        source: 'generic_webhook' as const,
        occurredAt: v.collected_at,
        evidence: v.source ? { source: v.source } : {},
      },
    ];
  });
}

function genericCustomer(c: GenericCustomerInput): NormalizedCustomer {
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

export interface NormalizedRefund {
  source: Source;
  externalId: string;
  orderExternalId: string;
  amountMinor: number;
  currency: string;
  refundedAt: string;
}

export function normalizeShopifyRefund(p: Json): NormalizedRefund | null {
  const txs = Array.isArray(p.transactions) ? (p.transactions as Json[]) : [];
  const ok = txs.filter((t) => t.kind === 'refund' && t.status === 'success');
  if (!ok.length) return null;
  const currency = required(ok[0]!.currency, 'currency').toUpperCase();
  const amountMinor = ok.reduce(
    (sum, t) => sum + toMinorUnits(required(t.amount, 'amount'), currency),
    0,
  );
  return {
    source: 'shopify',
    externalId: required(p.id, 'id'),
    orderExternalId: required(p.order_id, 'order_id'),
    amountMinor,
    currency,
    refundedAt: required(p.created_at ?? p.processed_at, 'created_at'),
  };
}

export function normalizeGeneric(e: GenericWebhookEvent): {
  checkout?: NormalizedCheckout;
  order?: NormalizedOrder;
  refund?: NormalizedRefund;
} {
  if (e.type === 'refund') {
    return {
      refund: {
        source: 'generic',
        externalId: e.data.refund_id,
        orderExternalId: e.data.order_id,
        amountMinor: e.data.amount_minor,
        currency: e.data.currency,
        refundedAt: e.occurred_at,
      },
    };
  }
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
        discountCodes: e.data.discount_code ? [e.data.discount_code.toUpperCase()] : [],
        consents: genericConsents(e.data.customer),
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
      provinceCode: e.data.customer.province_code ?? null,
      consents: genericConsents(e.data.customer),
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
