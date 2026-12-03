import { sql } from 'kysely';
import type { Tx } from '../../db/client.js';
import type {
  NormalizedCheckout,
  NormalizedCustomer,
  NormalizedOrder,
  Source,
} from './normalize.js';

/*
 * Ordering rules (ADR-0016):
 *  - source_updated_at is the version; an update applies only if strictly newer
 *    (equal = idempotent replay, older = out-of-order, both ignored).
 *  - 'completed' is terminal for a checkout.
 *  - An order may arrive before its checkout: we create a placeholder checkout
 *    (source_updated_at NULL) that the real checkout data later fills in.
 */

export async function upsertCustomer(
  tx: Tx,
  tenantId: string,
  source: Source,
  c: NormalizedCustomer,
): Promise<string> {
  const { rows } = await sql<{ id: string }>`
    INSERT INTO customers (tenant_id, source, external_id, email, phone_e164, first_name, country_code)
    VALUES (${tenantId}, ${source}, ${c.externalId}, ${c.email}, ${c.phoneE164}, ${c.firstName}, ${c.countryCode})
    ON CONFLICT (tenant_id, source, external_id) DO UPDATE SET
      email        = COALESCE(EXCLUDED.email, customers.email),
      phone_e164   = COALESCE(EXCLUDED.phone_e164, customers.phone_e164),
      first_name   = COALESCE(EXCLUDED.first_name, customers.first_name),
      country_code = COALESCE(EXCLUDED.country_code, customers.country_code),
      updated_at   = now()
    RETURNING id`.execute(tx);
  return rows[0]!.id;
}

export async function upsertCheckout(
  tx: Tx,
  tenantId: string,
  c: NormalizedCheckout,
): Promise<{ id: string; status: string }> {
  const customerId = c.customer ? await upsertCustomer(tx, tenantId, c.source, c.customer) : null;
  await sql`
    INSERT INTO checkouts (tenant_id, source, external_id, display_name, customer_id, status, email, phone_e164, country_code,
                           province_code, currency, total_minor, line_items, recovery_url, decline_reason,
                           source_created_at, source_updated_at, completed_at)
    VALUES (${tenantId}, ${c.source}, ${c.externalId}, ${c.displayName}, ${customerId}, ${c.status}, ${c.email}, ${c.phoneE164},
            ${c.countryCode}, ${c.provinceCode}, ${c.currency}, ${c.totalMinor}, ${JSON.stringify(c.lineItems)}::jsonb, ${c.recoveryUrl},
            ${c.declineReason}, ${c.sourceCreatedAt}, ${c.sourceUpdatedAt}, ${c.completedAt})
    ON CONFLICT (tenant_id, source, external_id) DO UPDATE SET
      customer_id       = COALESCE(EXCLUDED.customer_id, checkouts.customer_id),
      display_name      = COALESCE(EXCLUDED.display_name, checkouts.display_name),
      status            = CASE WHEN checkouts.status = 'completed' THEN 'completed' ELSE EXCLUDED.status END,
      email             = COALESCE(EXCLUDED.email, checkouts.email),
      phone_e164        = COALESCE(EXCLUDED.phone_e164, checkouts.phone_e164),
      country_code      = COALESCE(EXCLUDED.country_code, checkouts.country_code),
      province_code     = COALESCE(EXCLUDED.province_code, checkouts.province_code),
      currency          = COALESCE(EXCLUDED.currency, checkouts.currency),
      total_minor       = COALESCE(EXCLUDED.total_minor, checkouts.total_minor),
      line_items        = CASE WHEN jsonb_array_length(EXCLUDED.line_items) > 0
                               THEN EXCLUDED.line_items ELSE checkouts.line_items END,
      recovery_url      = COALESCE(EXCLUDED.recovery_url, checkouts.recovery_url),
      decline_reason    = EXCLUDED.decline_reason,
      source_created_at = COALESCE(checkouts.source_created_at, EXCLUDED.source_created_at),
      source_updated_at = EXCLUDED.source_updated_at,
      completed_at      = COALESCE(checkouts.completed_at, EXCLUDED.completed_at),
      updated_at        = now()
    WHERE checkouts.source_updated_at IS NULL OR EXCLUDED.source_updated_at > checkouts.source_updated_at
  `.execute(tx);
  return findCheckout(tx, tenantId, c.source, c.externalId);
}

async function findCheckout(tx: Tx, tenantId: string, source: Source, externalId: string) {
  const { rows } = await sql<{ id: string; status: string }>`
    SELECT id, status FROM checkouts WHERE tenant_id = ${tenantId} AND source = ${source} AND external_id = ${externalId}`.execute(
    tx,
  );
  return rows[0]!;
}

/** Terminal transition, applied regardless of version. Creates a placeholder if needed. */
export async function completeCheckout(
  tx: Tx,
  tenantId: string,
  source: Source,
  externalId: string,
  completedAt: string | null,
  fallback: { currency: string; totalMinor: number },
): Promise<string> {
  await sql`
    INSERT INTO checkouts (tenant_id, source, external_id, status, currency, total_minor, completed_at)
    VALUES (${tenantId}, ${source}, ${externalId}, 'completed', ${fallback.currency}, ${fallback.totalMinor},
            COALESCE(${completedAt}::timestamptz, now()))
    ON CONFLICT (tenant_id, source, external_id) DO UPDATE SET
      status       = 'completed',
      completed_at = COALESCE(checkouts.completed_at, EXCLUDED.completed_at),
      updated_at   = now()
  `.execute(tx);
  return (await findCheckout(tx, tenantId, source, externalId)).id;
}

export async function upsertOrder(
  tx: Tx,
  tenantId: string,
  o: NormalizedOrder,
): Promise<{ orderId: string; checkoutId: string | null }> {
  const customerId = o.customer ? await upsertCustomer(tx, tenantId, o.source, o.customer) : null;
  await sql`
    INSERT INTO orders (tenant_id, source, external_id, checkout_external_id, customer_id, email, phone_e164,
                        currency, total_minor, financial_status, discount_codes, source_created_at, source_updated_at)
    VALUES (${tenantId}, ${o.source}, ${o.externalId}, ${o.checkoutExternalId}, ${customerId}, ${o.email},
            ${o.phoneE164}, ${o.currency}, ${o.totalMinor}, ${o.financialStatus}, ${o.discountCodes}::text[],
            ${o.sourceCreatedAt}, ${o.sourceUpdatedAt})
    ON CONFLICT (tenant_id, source, external_id) DO UPDATE SET
      checkout_external_id = COALESCE(EXCLUDED.checkout_external_id, orders.checkout_external_id),
      customer_id          = COALESCE(EXCLUDED.customer_id, orders.customer_id),
      email                = COALESCE(EXCLUDED.email, orders.email),
      phone_e164           = COALESCE(EXCLUDED.phone_e164, orders.phone_e164),
      currency             = EXCLUDED.currency,
      total_minor          = EXCLUDED.total_minor,
      financial_status     = EXCLUDED.financial_status,
      discount_codes       = (SELECT array_agg(DISTINCT x) FROM unnest(orders.discount_codes || EXCLUDED.discount_codes) x),
      source_updated_at    = EXCLUDED.source_updated_at,
      updated_at           = now()
    WHERE EXCLUDED.source_updated_at > orders.source_updated_at
  `.execute(tx);
  const { rows } = await sql<{ id: string }>`
    SELECT id FROM orders WHERE tenant_id = ${tenantId} AND source = ${o.source} AND external_id = ${o.externalId}`.execute(
    tx,
  );
  const orderId = rows[0]!.id;
  let checkoutId: string | null = null;
  if (o.checkoutExternalId) {
    checkoutId = await completeCheckout(
      tx,
      tenantId,
      o.source,
      o.checkoutExternalId,
      o.sourceCreatedAt,
      {
        currency: o.currency,
        totalMinor: o.totalMinor,
      },
    );
  }
  return { orderId, checkoutId };
}
