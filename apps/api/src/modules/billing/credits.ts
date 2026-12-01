import { sql } from 'kysely';
import { withContext, type Db, type Tx } from '../../db/client.js';
import { decrypt } from '../../lib/crypto.js';
import type { Queue } from '../../queue/queue.js';
import type { JourneyDeps } from '../journeys/deps.js';
import { journeyEvent } from '../journeys/events.js';
import { feeFor } from './fees.js';
import { convertMinor } from './fx.js';
import { ratesOn } from './fx-store.js';
import { postEntry, ensureAccounts } from './ledger.js';

export const BILLING_QUEUES = {
  evaluate: 'billing.evaluate',
  tag: 'billing.tag',
  fx: 'billing.fx_refresh',
} as const;
export const SHOPIFY_TAG = 'revenue-os';

/**
 * Called inside the ingestion transaction when an order completes a journey that
 * contacted the customer (never for holdout). Evaluation happens later (ticker).
 */
export async function openCredit(tx: Tx, tenantId: string, journeyId: string, orderId: string) {
  await tx
    .insertInto('credits')
    .values({ tenant_id: tenantId, journey_id: journeyId, order_id: orderId })
    .onConflict((oc) => oc.constraint('credits_order_uniq').doNothing())
    .execute();
}

export async function tickBilling(db: Db, queue: Queue, limit = 500) {
  const due = await sql<{
    id: string;
    tenant_id: string;
  }>`SELECT * FROM credits_due(${limit})`.execute(db);
  for (const c of due.rows)
    await queue.enqueue(
      BILLING_QUEUES.evaluate,
      { tenantId: c.tenant_id, creditId: c.id },
      { singletonKey: `eval:${c.id}` },
    );
  const tag = await sql<{
    id: string;
    tenant_id: string;
  }>`SELECT * FROM credits_to_tag(${limit})`.execute(db);
  for (const c of tag.rows)
    await queue.enqueue(
      BILLING_QUEUES.tag,
      { tenantId: c.tenant_id, creditId: c.id },
      { singletonKey: `tag:${c.id}` },
    );
}

/**
 * Credited (ISFY "credited by link") only if the order is inside the journey's
 * 72 h window AND at least one of, before the order:
 *  - a human click on our tracked recovery link (preview bots excluded),
 *  - our discount code redeemed by this order,
 *  - an answered call (by a human, not a machine).
 * "SMS delivered" alone is never enough. Fee = fee_bps of the order converted to
 * the billing currency with the ECB rate of the order date (stored on the entry).
 * Idempotent: the credit row is locked and the fee entry key is fee:<order>.
 */
export async function evaluateCredit(
  db: Db,
  queue: Queue,
  _deps: JourneyDeps,
  job: { tenantId: string; creditId: string },
  now: Date = new Date(),
): Promise<void> {
  const tagIt = await withContext(db, { tenantId: job.tenantId, userId: null }, async (tx) => {
    const c = await tx
      .selectFrom('credits')
      .selectAll()
      .where('id', '=', job.creditId)
      .forUpdate()
      .executeTakeFirst();
    if (!c || c.status !== 'pending') return false;
    const o = await tx
      .selectFrom('orders')
      .select([
        'id',
        'source',
        'external_id',
        'currency',
        'total_minor',
        'source_created_at',
        'created_at',
      ])
      .where('id', '=', c.order_id)
      .executeTakeFirstOrThrow();
    const j = await tx
      .selectFrom('recovery_journeys')
      .select(['is_holdout', 'started_at', 'expires_at'])
      .where('id', '=', c.journey_id)
      .executeTakeFirstOrThrow();
    const orderAt = new Date(o.source_created_at ?? o.created_at);
    const finish = async (status: 'not_credited', reasons: string[] = []) => {
      await tx
        .updateTable('credits')
        .set({ status, reasons, evaluated_at: now })
        .where('id', '=', c.id)
        .execute();
      await journeyEvent(tx, job.tenantId, c.journey_id, 'credit_evaluated', { status, reasons });
      return false;
    };
    if (j.is_holdout || orderAt > new Date(j.expires_at) || orderAt < new Date(j.started_at))
      return finish('not_credited');

    const reasons: string[] = [];
    const clicked = await tx
      .selectFrom('link_clicks')
      .select('id')
      .where('journey_id', '=', c.journey_id)
      .where('is_bot', '=', false)
      .where('clicked_at', '<=', orderAt)
      .executeTakeFirst();
    if (clicked) reasons.push('link_click');
    const code = await tx
      .selectFrom('discount_codes')
      .select('id')
      .where('journey_id', '=', c.journey_id)
      .where('redeemed_order_id', '=', o.id)
      .executeTakeFirst();
    if (code) reasons.push('discount_code');
    const call = await tx
      .selectFrom('calls')
      .select('id')
      .where('journey_id', '=', c.journey_id)
      .where('answered_by', '=', 'human')
      .where('answered_at', '<=', orderAt)
      .executeTakeFirst();
    // a human closer who reached the customer is an answered call too (outcome recorded before the order)
    const closer = call
      ? null
      : await tx
          .selectFrom('call_tasks')
          .select('id')
          .where('journey_id', '=', c.journey_id)
          .where('target', '=', 'human')
          .where('outcome', 'in', ['reached_will_buy', 'reached_not_interested'])
          .where('completed_at', '<=', orderAt)
          .executeTakeFirst();
    if (call || closer) reasons.push('answered_call');
    if (!reasons.length) return finish('not_credited');

    const settings = await tx
      .selectFrom('tenant_settings')
      .select(['fee_bps'])
      .where('tenant_id', '=', job.tenantId)
      .executeTakeFirst();
    const bps = settings?.fee_bps ?? 1500;
    const { currency: billing } = await ensureAccounts(tx, job.tenantId);
    const amount = Number(o.total_minor);
    let converted = amount;
    let fx: Record<string, unknown> = {
      source: 'identity',
      from: o.currency,
      to: billing,
      rate: 1,
    };
    if (o.currency !== billing) {
      const rates = await ratesOn(tx, orderAt);
      if (
        !rates ||
        !(o.currency === 'EUR' || rates.perEur[o.currency]) ||
        !(billing === 'EUR' || rates.perEur[billing])
      ) {
        return false; // stay pending; retried after the next ECB refresh
      }
      const conv = convertMinor(amount, o.currency, billing, rates.perEur);
      converted = conv.amountMinor;
      fx = {
        source: 'ECB',
        from: o.currency,
        to: billing,
        rate: conv.rate,
        rate_date: rates.date,
        per_eur_from: o.currency === 'EUR' ? 1 : rates.perEur[o.currency],
        per_eur_to: billing === 'EUR' ? 1 : rates.perEur[billing],
      };
    }
    fx = { ...fx, order_amount_minor: amount, converted_minor: converted };
    const fee = feeFor(converted, bps);
    let entryId: string | null = null;
    if (fee > 0) {
      // Charged even if the wallet goes negative: this journey was contacted while funded (debt).
      entryId = (
        await postEntry(tx, {
          tenantId: job.tenantId,
          kind: 'fee',
          idempotencyKey: `fee:${o.id}`,
          description: `${bps / 100}% of order ${o.external_id} (${reasons.join(', ')})`,
          currency: billing,
          debitWallet: fee,
          creditKind: 'platform_revenue',
          orderId: o.id,
          fx,
        })
      ).entryId;
    }
    await tx
      .updateTable('credits')
      .set({
        status: 'credited',
        reasons,
        fee_bps: bps,
        order_amount_minor: amount,
        order_currency: o.currency,
        fee_minor: fee,
        fee_currency: billing,
        order_amount_billing_minor: converted,
        fee_entry_id: entryId,
        evaluated_at: now,
      })
      .where('id', '=', c.id)
      .execute();
    await journeyEvent(tx, job.tenantId, c.journey_id, 'credit_evaluated', {
      status: 'credited',
      reasons,
      fee_minor: fee,
      currency: billing,
    });
    return o.source === 'shopify';
  });
  if (tagIt)
    await queue.enqueue(
      BILLING_QUEUES.tag,
      { tenantId: job.tenantId, creditId: job.creditId },
      { singletonKey: `tag:${job.creditId}` },
    );
}

/** Tag the credited order "revenue-os" on Shopify so the merchant can verify our billing. */
export async function tagCreditedOrder(
  db: Db,
  deps: JourneyDeps,
  job: { tenantId: string; creditId: string },
): Promise<void> {
  const ctx = { tenantId: job.tenantId, userId: null };
  const target = await withContext(db, ctx, async (tx) => {
    const r = await tx
      .selectFrom('credits as c')
      .innerJoin('orders as o', 'o.id', 'c.order_id')
      .select(['c.status', 'c.shopify_tagged_at', 'o.source', 'o.external_id'])
      .where('c.id', '=', job.creditId)
      .executeTakeFirst();
    if (!r || r.status !== 'credited' || r.shopify_tagged_at || r.source !== 'shopify') return null;
    const shop = await tx
      .selectFrom('shopify_shops')
      .select(['shop_domain', 'access_token_enc'])
      .where('uninstalled_at', 'is', null)
      .where('access_token_enc', 'is not', null)
      .executeTakeFirst();
    return shop?.access_token_enc
      ? {
          shop: shop.shop_domain,
          token: decrypt(shop.access_token_enc, deps.env.ENCRYPTION_KEY),
          orderId: r.external_id,
        }
      : null;
  });
  if (!target) return;
  await deps.shopify.tagOrder(target.shop, target.token, `gid://shopify/Order/${target.orderId}`, [
    SHOPIFY_TAG,
  ]);
  await withContext(db, ctx, (tx) =>
    tx
      .updateTable('credits')
      .set({ shopify_tagged_at: new Date() })
      .where('id', '=', job.creditId)
      .execute(),
  );
}
