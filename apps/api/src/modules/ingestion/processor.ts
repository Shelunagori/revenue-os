import { sql } from 'kysely';
import { GenericWebhookEvent } from '@revenue-os/shared';
import { withContext, type Db, type Tx } from '../../db/client.js';
import { maskEmail, maskPhone } from '../../lib/pii.js';
import { normalizeGeneric, normalizeShopifyCheckout, normalizeShopifyOrder } from './normalize.js';
import { handleCustomerRedact, handleDataRequest, handleShopRedact } from './privacy.js';
import { upsertCheckout, upsertOrder } from './store.js';

export const MAX_ATTEMPTS = 5;
export const PRIVACY_TOPICS = new Set([
  'customers/data_request',
  'customers/redact',
  'shop/redact',
]);

type Json = Record<string, unknown>;
type Outcome = 'processed' | 'ignored';

async function handleShopify(
  tx: Tx,
  tenantId: string,
  eventId: string,
  topic: string,
  p: Json,
): Promise<Outcome> {
  switch (topic) {
    case 'checkouts/create':
    case 'checkouts/update':
      await upsertCheckout(tx, tenantId, normalizeShopifyCheckout(p));
      return 'processed';
    case 'orders/create':
    case 'orders/updated':
    case 'orders/paid':
      await upsertOrder(tx, tenantId, normalizeShopifyOrder(p));
      return 'processed';
    case 'app/uninstalled':
      await sql`
        UPDATE shopify_shops SET uninstalled_at = now(), access_token_enc = NULL, webhooks_registered = false, updated_at = now()
        WHERE tenant_id = ${tenantId} AND shop_domain = ${String(p.myshopify_domain ?? p.domain ?? '')}`.execute(
        tx,
      );
      return 'processed';
    case 'customers/data_request':
      await handleDataRequest(tx, tenantId, p);
      return 'processed';
    case 'customers/redact':
      await handleCustomerRedact(tx, tenantId, p);
      return 'processed';
    case 'shop/redact':
      await handleShopRedact(tx, tenantId, eventId, p);
      return 'processed';
    default:
      return 'ignored';
  }
}

async function handleGeneric(tx: Tx, tenantId: string, p: unknown): Promise<Outcome> {
  const n = normalizeGeneric(GenericWebhookEvent.parse(p));
  if (n.checkout) await upsertCheckout(tx, tenantId, n.checkout);
  if (n.order) await upsertOrder(tx, tenantId, n.order);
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
          ? await handleShopify(tx, job.tenantId, ev.id, ev.topic, payload)
          : await handleGeneric(tx, job.tenantId, payload);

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
