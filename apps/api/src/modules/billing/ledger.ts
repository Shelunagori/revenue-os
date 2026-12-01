import type { Tx } from '../../db/client.js';

export type AccountKind = 'merchant_wallet' | 'platform_revenue' | 'topup_clearing';

/** Per-tenant accounts in the tenant's billing currency (fixed at creation). */
export async function ensureAccounts(
  tx: Tx,
  tenantId: string,
): Promise<{ currency: string; ids: Record<AccountKind, string> }> {
  const existing = await tx
    .selectFrom('ledger_accounts')
    .select(['id', 'kind', 'currency'])
    .execute();
  let currency = existing[0]?.currency;
  if (existing.length < 3) {
    if (!currency) {
      const s = await tx
        .selectFrom('tenant_settings')
        .select('billing_currency')
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      currency = s?.billing_currency ?? 'USD';
    }
    await tx
      .insertInto('ledger_accounts')
      .values(
        (['merchant_wallet', 'platform_revenue', 'topup_clearing'] as const).map((kind) => ({
          tenant_id: tenantId,
          kind,
          currency: currency!,
        })),
      )
      .onConflict((oc) => oc.constraint('ledger_accounts_kind_uniq').doNothing())
      .execute();
  }
  const rows =
    existing.length >= 3
      ? existing
      : await tx.selectFrom('ledger_accounts').select(['id', 'kind', 'currency']).execute();
  return {
    currency: rows[0]!.currency,
    ids: Object.fromEntries(rows.map((r) => [r.kind, r.id])) as Record<AccountKind, string>,
  };
}

export interface EntryInput {
  tenantId: string;
  kind: 'topup' | 'fee' | 'fee_reversal';
  idempotencyKey: string;
  description: string;
  currency: string;
  /** exactly one of debitWallet / creditWallet (positive minor units) */
  debitWallet?: number;
  creditWallet?: number;
  /** the other side of the entry */
  creditKind?: AccountKind;
  debitKind?: AccountKind;
  orderId?: string | null;
  fx?: Record<string, unknown> | null;
  actorUserId?: string | null;
}

/**
 * Posts one balanced entry (wallet + one counter account). Idempotent on
 * (tenant, idempotency_key): a replay returns the existing entry and posts nothing.
 * The wallet posting is always written first (consistent lock order -> no deadlocks).
 * Balance + invariants are enforced by database triggers (migration 0007).
 */
export async function postEntry(
  tx: Tx,
  e: EntryInput,
): Promise<{ entryId: string; created: boolean }> {
  const walletDelta = e.creditWallet ?? (e.debitWallet !== undefined ? -e.debitWallet : 0);
  if (!walletDelta) throw new Error('postEntry: zero amount');
  const counter = e.creditKind ?? e.debitKind;
  if (!counter) throw new Error('postEntry: counter account required');
  const { currency, ids } = await ensureAccounts(tx, e.tenantId);
  if (currency !== e.currency)
    throw new Error(`postEntry: wallet currency is ${currency}, got ${e.currency}`);

  const entry = await tx
    .insertInto('journal_entries')
    .values({
      tenant_id: e.tenantId,
      kind: e.kind,
      idempotency_key: e.idempotencyKey,
      description: e.description,
      order_id: e.orderId ?? null,
      fx: e.fx ? JSON.stringify(e.fx) : null,
      actor_user_id: e.actorUserId ?? null,
    })
    .onConflict((oc) => oc.constraint('journal_entries_idem').doNothing())
    .returning('id')
    .executeTakeFirst();
  if (!entry) {
    const prior = await tx
      .selectFrom('journal_entries')
      .select('id')
      .where('idempotency_key', '=', e.idempotencyKey)
      .executeTakeFirstOrThrow();
    return { entryId: prior.id, created: false };
  }
  await tx
    .insertInto('journal_postings')
    .values([
      {
        entry_id: entry.id,
        tenant_id: e.tenantId,
        account_id: ids.merchant_wallet,
        amount_minor: walletDelta,
        currency,
      },
      {
        entry_id: entry.id,
        tenant_id: e.tenantId,
        account_id: ids[counter],
        amount_minor: -walletDelta,
        currency,
      },
    ])
    .execute();
  return { entryId: entry.id, created: true };
}

export async function walletState(tx: Tx, tenantId: string) {
  const w = await tx
    .selectFrom('ledger_accounts')
    .select(['balance_minor', 'currency'])
    .where('kind', '=', 'merchant_wallet')
    .executeTakeFirst();
  const currency =
    w?.currency ??
    (
      await tx
        .selectFrom('tenant_settings')
        .select('billing_currency')
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst()
    )?.billing_currency ??
    'USD';
  const balanceMinor = Number(w?.balance_minor ?? 0);
  return {
    currency,
    balanceMinor,
    debtMinor: Math.max(0, -balanceMinor),
    paused: balanceMinor <= 0,
  };
}
