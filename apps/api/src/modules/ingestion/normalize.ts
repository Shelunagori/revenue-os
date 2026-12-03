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
  /** What people see as the checkout number (Shopify `name`, e.g. "#1001"). */
  displayName: string | null;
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
/**
 * First non-empty of `fields` on `obj`. The error names what we were looking for and
 * where, e.g. "missing required field: checkout id (looked for: token, id)".
 */
function pick(obj: Json, label: string, fields: string[]): string {
  for (const f of fields) {
    const s = str(obj[f]);
    if (s) return s;
  }
  throw new Error(`missing required field: ${label} (looked for: ${fields.join(', ')})`);
}
const optional = (obj: Json, fields: string[]): string | null => {
  for (const f of fields) {
    const s = str(obj[f]);
    if (s) return s;
  }
  return null;
};
/** shipping_address arrives as [] when protected customer data is not granted. */
const address = (p: Json): Json => {
  const a = p.shipping_address ?? p.billing_address;
  return a && typeof a === 'object' && !Array.isArray(a) ? (a as Json) : {};
};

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
  // 2026-10 name: buyer_accepts_sms_marketing (older: buyer_accepts_sms)
  const accepted = p.buyer_accepts_sms_marketing === true || p.buyer_accepts_sms === true;
  if (accepted && checkoutSmsPhone && updatedAt) {
    out.push({
      phone: checkoutSmsPhone,
      channel: 'sms',
      action: 'granted',
      source: 'shopify_sms_marketing',
      occurredAt: updatedAt,
      evidence: {
        field:
          p.buyer_accepts_sms_marketing === true
            ? 'buyer_accepts_sms_marketing'
            : 'buyer_accepts_sms',
      },
    });
  }
  return out;
}

export function normalizeShopifyCheckout(p: Json): NormalizedCheckout {
  const currency = pick(p, 'currency', ['presentment_currency', 'currency']).toUpperCase();
  const ship = address(p);
  const country = str(ship.country_code)?.toUpperCase() ?? null;
  const customer = shopifyCustomer(p, country);
  const phone =
    normalizePhone(str(p.phone), country) ??
    customer?.phoneE164 ??
    normalizePhone(str(ship.phone), country);
  const items = Array.isArray(p.line_items) ? (p.line_items as Json[]) : [];
  return {
    source: 'shopify',
    // 2026-10 checkout webhooks carry no `id`; `token` is stable across create/update
    // and is what orders reference (checkout_token). Older payloads: token or id.
    externalId: pick(p, 'checkout id', ['token', 'id']),
    displayName: str(p.name)?.slice(0, 64) ?? null,
    status: p.completed_at ? 'completed' : 'open',
    customer,
    email: lower(p.email) ?? customer?.email ?? null,
    phoneE164: phone,
    countryCode: country,
    provinceCode: str(ship.province_code)?.toUpperCase() ?? null,
    consents: shopifyConsents(p, phone, country),
    currency,
    totalMinor: toMinorUnits(pick(p, 'total', ['total_price']), currency),
    lineItems: items.map((li) => ({
      title: String(li.title ?? ''),
      quantity: Number(li.quantity ?? 1),
      unit_price_minor: toMinorUnits(String(li.price ?? '0'), currency),
      ...(li.sku ? { sku: String(li.sku) } : {}),
    })),
    recoveryUrl: str(p.abandoned_checkout_url),
    declineReason: null,
    sourceCreatedAt: str(p.created_at),
    sourceUpdatedAt: pick(p, 'updated at', ['updated_at', 'created_at']),
    completedAt: str(p.completed_at),
  };
}

export function normalizeShopifyOrder(p: Json): NormalizedOrder {
  const currency = pick(p, 'currency', ['presentment_currency', 'currency']).toUpperCase();
  const ship = address(p);
  const country = str(ship.country_code)?.toUpperCase() ?? null;
  const customer = shopifyCustomer(p, country);
  const phone = normalizePhone(str(p.phone), country) ?? customer?.phoneE164 ?? null;
  const codes = Array.isArray(p.discount_codes)
    ? (p.discount_codes as Json[]).map((d) => str(d.code)).filter((c): c is string => !!c)
    : [];
  return {
    source: 'shopify',
    externalId: pick(p, 'order id', ['id']),
    // same key as the checkout's externalId (token first)
    checkoutExternalId: optional(p, ['checkout_token', 'checkout_id']),
    customer,
    email: lower(p.email) ?? customer?.email ?? null,
    phoneE164: phone,
    currency,
    totalMinor: toMinorUnits(pick(p, 'total', ['total_price']), currency),
    financialStatus: str(p.financial_status),
    discountCodes: codes.map((c) => c.toUpperCase()),
    consents: shopifyConsents(p, phone, country),
    sourceCreatedAt: str(p.created_at),
    sourceUpdatedAt: pick(p, 'updated at', ['updated_at', 'created_at']),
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
  const currency = pick(ok[0]!, 'refund currency', ['currency']).toUpperCase();
  const amountMinor = ok.reduce(
    (sum, t) => sum + toMinorUnits(pick(t, 'refund amount', ['amount']), currency),
    0,
  );
  return {
    source: 'shopify',
    externalId: pick(p, 'refund id', ['id']),
    orderExternalId: pick(p, 'refund order id', ['order_id']),
    amountMinor,
    currency,
    refundedAt: pick(p, 'refunded at', ['created_at', 'processed_at']),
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
      displayName: null,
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
