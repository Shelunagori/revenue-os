import { sql } from 'kysely';
import type { Tx } from '../../db/client.js';
import { normalizePhone } from '../../lib/pii.js';
import { phoneHash } from '../compliance/consent.js';

export interface PrivacyOptions {
  /** Server-side pepper for the suppression hash (ADR-0023). */
  piiPepper?: string;
}

/**
 * Erase every trace of these phones for the tenant (ledger, messages, calls) via
 * the redact_phone() definer function; opted-out phones survive only as
 * HMAC-SHA256(pepper, phone) in suppression_list.
 */
async function redactPhones(
  tx: Tx,
  tenantId: string,
  phones: Iterable<string>,
  opts: PrivacyOptions,
) {
  if (!opts.piiPepper) throw new Error('PII_PEPPER is required for redaction');
  const totals = {
    suppressed: false,
    consent_events: 0,
    outbound_messages: 0,
    inbound_messages: 0,
    call_tasks: 0,
  };
  for (const phone of new Set(phones)) {
    const { rows } = await sql<{ r: typeof totals }>`
      SELECT redact_phone(${tenantId}::uuid, ${phone}, ${phoneHash(opts.piiPepper, phone)}) AS r`.execute(
      tx,
    );
    const r = rows[0]!.r;
    totals.suppressed ||= r.suppressed;
    totals.consent_events += r.consent_events;
    totals.outbound_messages += r.outbound_messages;
    totals.inbound_messages += r.inbound_messages;
    totals.call_tasks += r.call_tasks;
  }
  return totals;
}

/*
 * Shopify mandatory compliance webhooks (also our GDPR path). See ADR-0018.
 * Orders keep their money fields after redaction (accounting / wallet ledger
 * need them); every personal field is nulled.
 */

type Json = Record<string, unknown>;
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

async function scrubInbox(
  tx: Tx,
  tenantId: string,
  needles: string[],
  customerId: string | null,
): Promise<number> {
  const terms = needles.filter((n) => n.length >= 5);
  const { rows } = await sql<{ n: number }>`
    WITH hit AS (
      UPDATE webhook_events
      SET payload = jsonb_build_object('redacted', true, 'redacted_at', now())
      WHERE tenant_id = ${tenantId}
        AND source = 'shopify'
        AND (
          (${customerId}::text IS NOT NULL AND payload->'customer'->>'id' = ${customerId})
          OR EXISTS (SELECT 1 FROM unnest(${terms}::text[]) t WHERE strpos(lower(payload::text), lower(t)) > 0)
        )
      RETURNING 1
    ) SELECT count(*)::int AS n FROM hit`.execute(tx);
  return rows[0]?.n ?? 0;
}

export async function handleDataRequest(tx: Tx, tenantId: string, p: Json): Promise<void> {
  const customer = (p.customer ?? {}) as Json;
  const customerId = customer.id ? String(customer.id) : null;
  const email = customer.email ? String(customer.email).toLowerCase() : null;
  const phone = normalizePhone(customer.phone ? String(customer.phone) : null);
  const { rows } = await sql<{ customers: number; checkouts: number; orders: number }>`
    SELECT
      (SELECT count(*)::int FROM customers WHERE tenant_id = ${tenantId} AND source = 'shopify' AND external_id = ${customerId}) AS customers,
      (SELECT count(*)::int FROM checkouts WHERE tenant_id = ${tenantId} AND source = 'shopify'
         AND (email = ${email} OR phone_e164 = ${phone})) AS checkouts,
      (SELECT count(*)::int FROM orders WHERE tenant_id = ${tenantId} AND source = 'shopify'
         AND (email = ${email} OR phone_e164 = ${phone} OR external_id = ANY(${ids(p.orders_requested)}::text[]))) AS orders
  `.execute(tx);
  await tx
    .insertInto('privacy_requests')
    .values({
      tenant_id: tenantId,
      kind: 'customer_data_request',
      subject: JSON.stringify({
        customer_id: customerId,
        data_request_id: (p.data_request as Json | undefined)?.id
          ? String((p.data_request as Json).id)
          : null,
        orders_requested: ids(p.orders_requested),
      }),
      result: JSON.stringify(rows[0] ?? {}),
    })
    .execute();
}

export async function handleCustomerRedact(
  tx: Tx,
  tenantId: string,
  p: Json,
  opts: PrivacyOptions = {},
): Promise<void> {
  const customer = (p.customer ?? {}) as Json;
  const customerId = customer.id ? String(customer.id) : null;
  const email = customer.email ? String(customer.email).toLowerCase() : null;
  const phone = normalizePhone(customer.phone ? String(customer.phone) : null);
  const orderIds = ids(p.orders_to_redact);

  const internal = await sql<{ id: string }>`
    SELECT id FROM customers WHERE tenant_id = ${tenantId} AND source = 'shopify' AND external_id = ${customerId}`.execute(
    tx,
  );
  const internalId = internal.rows[0]?.id ?? null;

  // Collect every phone tied to this customer BEFORE nulling the columns.
  const linked = await sql<{ phone: string }>`
    SELECT phone_e164 AS phone FROM checkouts WHERE tenant_id = ${tenantId} AND source = 'shopify' AND phone_e164 IS NOT NULL
      AND (customer_id = ${internalId} OR email = ${email} OR phone_e164 = ${phone})
    UNION
    SELECT phone_e164 FROM orders WHERE tenant_id = ${tenantId} AND source = 'shopify' AND phone_e164 IS NOT NULL
      AND (customer_id = ${internalId} OR email = ${email} OR phone_e164 = ${phone} OR external_id = ANY(${orderIds}::text[]))
    UNION
    SELECT phone_e164 FROM customers WHERE id = ${internalId} AND phone_e164 IS NOT NULL`.execute(
    tx,
  );
  const phones = [...linked.rows.map((r) => r.phone), ...(phone ? [phone] : [])];

  const checkouts = await sql`
    UPDATE checkouts SET email = NULL, phone_e164 = NULL, recovery_url = NULL, customer_id = NULL, updated_at = now()
    WHERE tenant_id = ${tenantId} AND source = 'shopify'
      AND (customer_id = ${internalId} OR email = ${email} OR phone_e164 = ${phone})`.execute(tx);
  const orders = await sql`
    UPDATE orders SET email = NULL, phone_e164 = NULL, customer_id = NULL, updated_at = now()
    WHERE tenant_id = ${tenantId} AND source = 'shopify'
      AND (customer_id = ${internalId} OR email = ${email} OR phone_e164 = ${phone} OR external_id = ANY(${orderIds}::text[]))`.execute(
    tx,
  );
  await sql`DELETE FROM customers WHERE id = ${internalId}`.execute(tx);
  const scrubbed = await scrubInbox(
    tx,
    tenantId,
    [email, ...phones, customer.phone ? String(customer.phone) : null].filter(Boolean) as string[],
    customerId,
  );
  const erased = await redactPhones(tx, tenantId, phones, opts);

  await tx
    .insertInto('privacy_requests')
    .values({
      tenant_id: tenantId,
      kind: 'customer_redact',
      subject: JSON.stringify({ customer_id: customerId, orders_to_redact: orderIds }),
      status: 'completed',
      completed_at: new Date(),
      result: JSON.stringify({
        customers_deleted: internalId ? 1 : 0,
        checkouts_redacted: Number(checkouts.numAffectedRows ?? 0),
        orders_redacted: Number(orders.numAffectedRows ?? 0),
        events_scrubbed: scrubbed,
        ...erased,
      }),
    })
    .execute();
}

export async function handleShopRedact(
  tx: Tx,
  tenantId: string,
  eventId: string,
  p: Json,
  opts: PrivacyOptions = {},
): Promise<void> {
  const shop = String(p.shop_domain ?? '');
  const phones = await sql<{ phone: string }>`
    SELECT phone_e164 AS phone FROM checkouts WHERE tenant_id = ${tenantId} AND source = 'shopify' AND phone_e164 IS NOT NULL
    UNION SELECT phone_e164 FROM orders WHERE tenant_id = ${tenantId} AND source = 'shopify' AND phone_e164 IS NOT NULL
    UNION SELECT phone_e164 FROM customers WHERE tenant_id = ${tenantId} AND source = 'shopify' AND phone_e164 IS NOT NULL`.execute(
    tx,
  );
  const erased = await redactPhones(
    tx,
    tenantId,
    phones.rows.map((r) => r.phone),
    opts,
  );
  const del = async (table: 'orders' | 'checkouts' | 'customers') =>
    Number(
      (
        await sql`DELETE FROM ${sql.table(table)} WHERE tenant_id = ${tenantId} AND source = 'shopify'`.execute(
          tx,
        )
      ).numAffectedRows ?? 0,
    );
  const result = {
    orders: await del('orders'),
    checkouts: await del('checkouts'),
    customers: await del('customers'),
  };
  const events = await sql`
    DELETE FROM webhook_events WHERE tenant_id = ${tenantId} AND source = 'shopify' AND id <> ${eventId}`.execute(
    tx,
  );
  await sql`
    UPDATE shopify_shops SET access_token_enc = NULL, refresh_token_enc = NULL, uninstalled_at = COALESCE(uninstalled_at, now()), updated_at = now()
    WHERE tenant_id = ${tenantId} AND shop_domain = ${shop}`.execute(tx);
  await tx
    .insertInto('privacy_requests')
    .values({
      tenant_id: tenantId,
      kind: 'shop_redact',
      subject: JSON.stringify({ shop_domain: shop }),
      status: 'completed',
      completed_at: new Date(),
      result: JSON.stringify({ ...result, events: Number(events.numAffectedRows ?? 0), ...erased }),
    })
    .execute();
}
