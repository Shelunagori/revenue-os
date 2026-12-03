import { sql } from 'kysely';
import { GenericWebhookEvent } from '@revenue-os/shared';
import { withContext, type Db, type Tx } from '../../db/client.js';
import { maskEmail, maskPhone } from '../../lib/pii.js';
import {
  normalizeGeneric,
  normalizeShopifyCheckout,
  normalizeShopifyOrder,
  normalizeShopifyRefund,
} from './normalize.js';
import {
  handleCustomerRedact,
  handleDataRequest,
  handleShopRedact,
  type PrivacyOptions,
} from './privacy.js';
import { upsertCheckout, upsertOrder } from './store.js';
import { applyRefund } from '../billing/refunds.js';
import { applyTopupStatus } from '../billing/topups.js';
import { recordConsent } from '../compliance/consent.js';
import { ensureJourney, onCheckoutCompleted, redeemDiscounts } from '../journeys/engine.js';
import type { NormalizedCheckout, NormalizedOrder } from './normalize.js';

export const MAX_ATTEMPTS = 5;
export const PRIVACY_TOPICS = new Set([
  'customers/data_request',
  'customers/redact',
  'shop/redact',
]);

type Json = Record<string, unknown>;
type Outcome = 'processed' | 'ignored';

/** Checkout + consent + journey lifecycle, in the same transaction. */
async function applyCheckout(tx: Tx, tenantId: string, c: NormalizedCheckout, now: Date) {
  for (const consent of c.consents) await recordConsent(tx, tenantId, consent);
  const row = await upsertCheckout(tx, tenantId, c);
  if (row.status === 'completed') await onCheckoutCompleted(tx, tenantId, row.id, null, now);
  else await ensureJourney(tx, tenantId, row.id, now);
}

async function applyOrder(tx: Tx, tenantId: string, o: NormalizedOrder, now: Date) {
  for (const consent of o.consents) await recordConsent(tx, tenantId, consent);
  const { orderId, checkoutId } = await upsertOrder(tx, tenantId, o);
  await redeemDiscounts(tx, orderId, o.discountCodes, tenantId, now);
  if (checkoutId) await onCheckoutCompleted(tx, tenantId, checkoutId, orderId, now);
}

async function handleShopify(
  tx: Tx,
  tenantId: string,
  eventId: string,
  topic: string,
  p: Json,
  now: Date,
  opts: PrivacyOptions,
): Promise<Outcome> {
  switch (topic) {
    case 'checkouts/create':
    case 'checkouts/update':
      await applyCheckout(tx, tenantId, normalizeShopifyCheckout(p), now);
      return 'processed';
    case 'orders/create':
    case 'orders/updated':
    case 'orders/paid':
      await applyOrder(tx, tenantId, normalizeShopifyOrder(p), now);
      return 'processed';
    case 'app/uninstalled':
      await sql`
        UPDATE shopify_shops SET uninstalled_at = now(), access_token_enc = NULL, refresh_token_enc = NULL, webhooks_registered = false, updated_at = now()
        WHERE tenant_id = ${tenantId} AND shop_domain = ${String(p.myshopify_domain ?? p.domain ?? '')}`.execute(
        tx,
      );
      return 'processed';
    case 'refunds/create': {
      const r = normalizeShopifyRefund(p);
      if (!r) return 'ignored';
      await applyRefund(tx, tenantId, r);
      return 'processed';
    }
    case 'app_purchases_one_time/update': {
      // Signed by Shopify (HMAC verified at the edge): its status is authoritative.
      const purchase = (p.app_purchase_one_time ?? {}) as Json;
      const ref = String(purchase.admin_graphql_api_id ?? '');
      const status = String(purchase.status ?? '').toUpperCase();
      const t = await tx
        .selectFrom('topups')
        .select('id')
        .where('provider', '=', 'shopify')
        .where('provider_ref', '=', ref)
        .executeTakeFirst();
      if (!t) return 'ignored';
      const mapped =
        status === 'ACTIVE'
          ? 'active'
          : status === 'DECLINED'
            ? 'declined'
            : status === 'EXPIRED'
              ? 'expired'
              : null;
      if (!mapped) return 'ignored';
      await applyTopupStatus(tx, tenantId, t.id, mapped, now);
      return 'processed';
    }
    case 'customers/data_request':
      await handleDataRequest(tx, tenantId, p);
      return 'processed';
    case 'customers/redact':
      await handleCustomerRedact(tx, tenantId, p, opts);
      return 'processed';
    case 'shop/redact':
      await handleShopRedact(tx, tenantId, eventId, p, opts);
      return 'processed';
    default:
      return 'ignored';
  }
}

async function handleGeneric(tx: Tx, tenantId: string, p: unknown, now: Date): Promise<Outcome> {
  const n = normalizeGeneric(GenericWebhookEvent.parse(p));
  if (n.checkout) await applyCheckout(tx, tenantId, n.checkout, now);
  if (n.order) await applyOrder(tx, tenantId, n.order, now);
  if (n.refund) await applyRefund(tx, tenantId, n.refund);
  return 'processed';
}

/** Error text is stored + shown in the API: strip anything that looks like PII. */
export function safeError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, (m) => maskEmail(m))
    .replace(/\+?\d[\d\s()-]{7,}\d/g, (m) => maskPhone(m.replace(/[\s()-]/g, '')))
    .slice(0, 500);
}

/**
 * Processes one inbox event under the tenant's RLS context.
 * Idempotent: processed/ignored events are skipped; the row lock serializes
 * concurrent workers on the same event.
 * Throws on failure (queue retries with backoff) until MAX_ATTEMPTS, then marks failed.
 */
export async function processEvent(
  db: Db,
  job: { eventId: string; tenantId: string },
  now: Date = new Date(),
  opts: PrivacyOptions = {},
): Promise<void> {
  const ctx = { tenantId: job.tenantId, userId: null };
  try {
    await withContext(db, ctx, async (tx) => {
      const ev = await tx
        .selectFrom('webhook_events')
        .selectAll()
        .where('id', '=', job.eventId)
        .forUpdate()
        .executeTakeFirst();
      if (!ev || ev.status === 'processed' || ev.status === 'ignored' || ev.status === 'failed')
        return;

      const payload = ev.payload as Json;
      const outcome =
        ev.source === 'shopify'
          ? await handleShopify(tx, job.tenantId, ev.id, ev.topic, payload, now, opts)
          : await handleGeneric(tx, job.tenantId, payload, now);

      // Privacy events: never keep the PII that came in the request itself.
      const scrub = PRIVACY_TOPICS.has(ev.topic) && ev.topic !== 'shop/redact';
      await tx
        .updateTable('webhook_events')
        .set({
          status: outcome,
          attempts: ev.attempts + 1,
          last_error: null,
          processed_at: new Date(),
          ...(scrub ? { payload: JSON.stringify({ redacted: true, topic: ev.topic }) } : {}),
        })
        .where('id', '=', ev.id)
        .execute();
    });
  } catch (e) {
    const failed = await withContext(db, ctx, async (tx) => {
      const row = await tx
        .updateTable('webhook_events')
        .set((eb) => ({ attempts: eb('attempts', '+', 1), last_error: safeError(e) }))
        .where('id', '=', job.eventId)
        .returning(['attempts'])
        .executeTakeFirst();
      const done = (row?.attempts ?? MAX_ATTEMPTS) >= MAX_ATTEMPTS;
      if (done)
        await tx
          .updateTable('webhook_events')
          .set({ status: 'failed' })
          .where('id', '=', job.eventId)
          .execute();
      return done;
    });
    if (!failed) throw e;
  }
}
