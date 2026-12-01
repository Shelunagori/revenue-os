import type { Tx } from '../../db/client.js';
import { proportionalReversal } from './fees.js';
import { convertMinor } from './fx.js';
import { ratesOn } from './fx-store.js';
import { postEntry } from './ledger.js';

export const REFUND_WINDOW_DAYS = 30;

export interface RefundInput {
  source: 'shopify' | 'generic';
  externalId: string;
  orderExternalId: string;
  amountMinor: number;
  currency: string;
  refundedAt: string | Date;
}

/**
 * Refunds within 30 days of the order reverse the fee proportionally
 * (refund / order amount, floored, never more than what is left). Idempotent on
 * (source, refund id); the credit row lock serializes concurrent refunds.
 */
export async function applyRefund(tx: Tx, tenantId: string, r: RefundInput): Promise<string> {
  const order = await tx
    .selectFrom('orders')
    .select(['id', 'currency', 'source_created_at', 'created_at', 'external_id'])
    .where('source', '=', r.source)
    .where('external_id', '=', r.orderExternalId)
    .executeTakeFirst();
  if (!order) return 'unknown_order';
  const dup = await tx
    .selectFrom('refunds')
    .select('outcome')
    .where('source', '=', r.source)
    .where('external_id', '=', r.externalId)
    .executeTakeFirst();
  if (dup) return dup.outcome;

  const record = async (
    outcome: string,
    extra: { reversal_entry_id?: string; reversed_fee_minor?: number } = {},
  ) => {
    await tx
      .insertInto('refunds')
      .values({
        tenant_id: tenantId,
        order_id: order.id,
        source: r.source,
        external_id: r.externalId,
        amount_minor: r.amountMinor,
        currency: r.currency,
        refunded_at: new Date(r.refundedAt),
        outcome,
        ...extra,
      })
      .onConflict((oc) => oc.constraint('refunds_idem').doNothing())
      .execute();
    return outcome;
  };

  const credit = await tx
    .selectFrom('credits')
    .selectAll()
    .where('order_id', '=', order.id)
    .forUpdate()
    .executeTakeFirst();
  if (!credit || credit.status !== 'credited' || !credit.fee_minor || !credit.order_amount_minor)
    return record('not_credited');
  const orderAt = new Date(order.source_created_at ?? order.created_at);
  const refundedAt = new Date(r.refundedAt);
  if (refundedAt.getTime() - orderAt.getTime() > REFUND_WINDOW_DAYS * 86_400_000)
    return record('outside_window');

  let refundInOrderCcy = r.amountMinor;
  if (r.currency !== order.currency) {
    const rates = await ratesOn(tx, refundedAt);
    if (!rates) throw new Error('no FX rates for refund conversion');
    refundInOrderCcy = convertMinor(
      r.amountMinor,
      r.currency,
      order.currency,
      rates.perEur,
    ).amountMinor;
  }
  const reversal = proportionalReversal({
    feeMinor: Number(credit.fee_minor),
    orderMinor: Number(credit.order_amount_minor),
    refundMinor: refundInOrderCcy,
    alreadyReversed: Number(credit.reversed_fee_minor),
  });
  if (reversal <= 0) return record('nothing_left');
  const { entryId } = await postEntry(tx, {
    tenantId,
    kind: 'fee_reversal',
    idempotencyKey: `refund:${r.source}:${r.externalId}`,
    description: `Fee reversal for refund ${r.externalId} on order ${order.external_id}`,
    currency: credit.fee_currency!,
    creditWallet: reversal,
    debitKind: 'platform_revenue',
    orderId: order.id,
    fx: {
      refund_amount_minor: r.amountMinor,
      refund_currency: r.currency,
      refund_in_order_currency_minor: refundInOrderCcy,
    },
  });
  await tx
    .updateTable('credits')
    .set({ reversed_fee_minor: Number(credit.reversed_fee_minor) + reversal })
    .where('id', '=', credit.id)
    .execute();
  return record('reversed', { reversal_entry_id: entryId, reversed_fee_minor: reversal });
}
