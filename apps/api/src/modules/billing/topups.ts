import type { Tx } from '../../db/client.js';
import { audit } from '../../lib/audit.js';
import { ensureAccounts, postEntry } from './ledger.js';

export const TOPUP_AMOUNTS = [50, 100, 250, 500] as const;

/** Applies a provider-confirmed status. Idempotent (row lock + entry key topup:<id>). */
export async function applyTopupStatus(
  tx: Tx,
  tenantId: string,
  topupId: string,
  status: 'active' | 'declined' | 'expired',
  now: Date,
  actorUserId: string | null = null,
): Promise<'credited' | 'already' | 'declined' | 'expired'> {
  const t = await tx
    .selectFrom('topups')
    .selectAll()
    .where('id', '=', topupId)
    .forUpdate()
    .executeTakeFirst();
  if (!t) throw new Error('topup not found');
  if (t.status === 'active') return 'already';
  if (status !== 'active') {
    if (t.status === 'pending')
      await tx
        .updateTable('topups')
        .set({ status, confirmed_at: now })
        .where('id', '=', t.id)
        .execute();
    return status;
  }
  const { currency } = await ensureAccounts(tx, tenantId);
  const { entryId } = await postEntry(tx, {
    tenantId,
    kind: 'topup',
    idempotencyKey: `topup:${t.id}`,
    description: `${t.provider === 'shopify' ? 'Shopify bill' : 'Simulated'} top-up ${Number(t.amount_minor) / 100} ${t.currency}`,
    currency,
    creditWallet: Number(t.amount_minor),
    debitKind: 'topup_clearing',
    actorUserId,
  });
  await tx
    .updateTable('topups')
    .set({ status: 'active', confirmed_at: now, entry_id: entryId })
    .where('id', '=', t.id)
    .execute();
  await audit(tx, {
    tenantId,
    actorUserId,
    action: 'billing.topup',
    target: `topup:${t.id}`,
    meta: { amount_minor: Number(t.amount_minor), provider: t.provider },
  });
  return 'credited';
}
