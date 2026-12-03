import { z } from 'zod';
import { ListQuery, page } from './lists.js';

/**
 * Generic webhook (any non-Shopify store platform).
 *
 * Transport:
 *   POST /webhooks/generic
 *   X-RevOS-Key-Id:    whk_...            (identifies tenant + signing secret)
 *   X-RevOS-Timestamp: <unix seconds>     (rejected if more than 5 min skew)
 *   X-RevOS-Signature: v1=<hex HMAC-SHA256(secret, `${timestamp}.${rawBody}`)>
 *
 * Body: one event. `id` is the idempotency key (same id = same event, processed once).
 * Money is integer minor units + ISO 4217 currency.
 */

export const ShopDomain = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/, 'must be a *.myshopify.com domain');

const Currency = z.string().regex(/^[A-Z]{3}$/, 'ISO 4217 uppercase');
const AmountMinor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const ExternalId = z.string().min(1).max(128);

const ChannelConsent = z
  .object({
    granted: z.boolean(),
    // When the customer gave/withdrew consent. Required: consent must be provable.
    collected_at: z.string().datetime({ offset: true }),
    source: z.string().max(100).optional(),
  })
  .strict();

export const GenericConsent = z
  .object({ sms: ChannelConsent.optional(), voice: ChannelConsent.optional() })
  .strict();

export const GenericCustomer = z
  .object({
    id: ExternalId.optional(),
    consent: GenericConsent.optional(),
    email: z.string().trim().toLowerCase().email().max(254).optional(),
    phone: z.string().trim().max(32).optional(),
    first_name: z.string().trim().max(100).optional(),
    country_code: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .optional(),
    province_code: z
      .string()
      .regex(/^[A-Z]{2,3}$/)
      .optional(),
  })
  .strict()
  .refine((c) => c.email || c.phone, { message: 'customer needs email or phone' })
  .refine((c) => !c.consent || c.phone, { message: 'consent requires a phone', path: ['consent'] });

const LineItem = z
  .object({
    title: z.string().max(255),
    quantity: z.number().int().positive().max(10_000),
    unit_price_minor: AmountMinor,
    sku: z.string().max(128).optional(),
  })
  .strict();

const Envelope = {
  id: ExternalId,
  occurred_at: z.string().datetime({ offset: true }),
};

export const AbandonedCheckoutEvent = z
  .object({
    ...Envelope,
    type: z.literal('abandoned_checkout'),
    data: z
      .object({
        checkout_id: ExternalId,
        customer: GenericCustomer,
        currency: Currency,
        amount_minor: AmountMinor,
        items: z.array(LineItem).max(500).default([]),
        recovery_url: z.string().url().max(2048).optional(),
      })
      .strict(),
  })
  .strict();

export const DeclinedPaymentEvent = z
  .object({
    ...Envelope,
    type: z.literal('declined_payment'),
    data: z
      .object({
        checkout_id: ExternalId,
        customer: GenericCustomer,
        currency: Currency,
        amount_minor: AmountMinor,
        decline_reason: z.string().max(200).optional(),
        recovery_url: z.string().url().max(2048).optional(),
      })
      .strict(),
  })
  .strict();

export const SaleEvent = z
  .object({
    ...Envelope,
    type: z.literal('sale'),
    data: z
      .object({
        order_id: ExternalId,
        checkout_id: ExternalId.optional(),
        customer: GenericCustomer,
        currency: Currency,
        amount_minor: AmountMinor,
        discount_code: z.string().max(64).optional(),
      })
      .strict(),
  })
  .strict();

export const RefundEvent = z
  .object({
    ...Envelope,
    type: z.literal('refund'),
    data: z
      .object({
        order_id: ExternalId,
        refund_id: ExternalId,
        currency: Currency,
        amount_minor: AmountMinor.refine((v) => v > 0, 'must be > 0'),
      })
      .strict(),
  })
  .strict();

export const GenericWebhookEvent = z.discriminatedUnion('type', [
  AbandonedCheckoutEvent,
  DeclinedPaymentEvent,
  SaleEvent,
  RefundEvent,
]);
export type GenericWebhookEvent = z.infer<typeof GenericWebhookEvent>;

export const WebhookEventStatus = z.enum(['pending', 'processed', 'ignored', 'failed']);

export const WebhookEventSummary = z.object({
  id: z.string().uuid(),
  source: z.enum(['shopify', 'generic']),
  topic: z.string(),
  status: WebhookEventStatus,
  attempts: z.number().int(),
  lastError: z.string().nullable(),
  receivedAt: z.string(),
  processedAt: z.string().nullable(),
});
export const WebhookEventsResponse = page(WebhookEventSummary).extend({
  counts: z.object({ all: z.number().int(), failed: z.number().int() }),
});
export type WebhookEventsResponse = z.infer<typeof WebhookEventsResponse>;
export const WebhookEventsQuery = ListQuery({
  sort: ['received'] as const,
  filters: { status: WebhookEventStatus.optional() },
});

export const ShopifyInstallBody = z.object({ shop: ShopDomain }).strict();
export const ShopifyInstallResponse = z.object({ authorizeUrl: z.string().url() });
export type ShopifyInstallResponse = z.infer<typeof ShopifyInstallResponse>;

export const CreateWebhookKeyBody = z
  .object({ label: z.string().trim().max(80).default('') })
  .strict();
export const CreateWebhookKeyResponse = z.object({
  keyId: z.string(),
  secret: z.string(),
  label: z.string(),
});
export type CreateWebhookKeyResponse = z.infer<typeof CreateWebhookKeyResponse>;

export const IntegrationsResponse = z.object({
  shopify: z.array(
    z.object({
      shopDomain: z.string(),
      installedAt: z.string(),
      uninstalledAt: z.string().nullable(),
      webhooksRegistered: z.boolean(),
      /** Shopify refused the refresh token: the merchant must reconnect. */
      needsReauth: z.boolean(),
      webhookTopics: z.array(
        z.object({
          topic: z.string(),
          ok: z.boolean(),
          error: z.string().nullable(),
          at: z.string().nullable(),
        }),
      ),
    }),
  ),
  webhookKeys: z.array(
    z.object({
      keyId: z.string(),
      label: z.string(),
      createdAt: z.string(),
      revokedAt: z.string().nullable(),
    }),
  ),
});
export type IntegrationsResponse = z.infer<typeof IntegrationsResponse>;
