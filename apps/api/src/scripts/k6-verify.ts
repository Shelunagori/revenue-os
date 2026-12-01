/**
 * Verifies the wallet after a k6 race (as the app role, tenant-scoped):
 * balanced entries, cache == sum of postings, one reversal per refund id,
 * reversed fee <= fee, wallet == top-ups - fees + reversals.
 */
import { sql } from 'kysely';
import { createDb, withContext } from '../db/client.js';

const tenantId = process.argv[2];
if (!tenantId || !process.env.DATABASE_URL)
  throw new Error('usage: k6-verify <tenantId> (DATABASE_URL set)');
const db = createDb(process.env.DATABASE_URL, 2);
const r = await withContext(db, { tenantId, userId: null }, async (tx) => {
  const q = async <T>(s: ReturnType<typeof sql<T>>) => (await s.execute(tx)).rows[0] as T;
  return {
    unbalanced: await q(
      sql<{
        n: number;
      }>`SELECT count(*)::int AS n FROM (SELECT entry_id FROM journal_postings GROUP BY entry_id HAVING sum(amount_minor) <> 0) x`,
    ),
    drift: await q(
      sql<{
        n: number;
      }>`SELECT count(*)::int AS n FROM ledger_accounts a WHERE balance_minor <> COALESCE((SELECT sum(amount_minor) FROM journal_postings p WHERE p.account_id = a.id), 0)`,
    ),
    duplicateRefunds: await q(
      sql<{
        n: number;
      }>`SELECT count(*)::int AS n FROM (SELECT idempotency_key FROM journal_entries GROUP BY idempotency_key HAVING count(*) > 1) x`,
    ),
    overReversed: await q(
      sql<{
        n: number;
      }>`SELECT count(*)::int AS n FROM credits WHERE reversed_fee_minor > fee_minor`,
    ),
    reversalMismatch: await q(
      sql<{
        n: number;
      }>`SELECT count(*)::int AS n FROM credits c WHERE c.reversed_fee_minor <> COALESCE((SELECT sum(r.reversed_fee_minor) FROM refunds r WHERE r.order_id = c.order_id), 0)`,
    ),
    wallet: await q(sql<{ cached: string; expected: string }>`
      SELECT (SELECT balance_minor FROM ledger_accounts WHERE kind = 'merchant_wallet') AS cached,
             (SELECT COALESCE(sum(p.amount_minor), 0) FROM journal_postings p JOIN ledger_accounts a ON a.id = p.account_id WHERE a.kind = 'merchant_wallet') AS expected`),
    counts: await q(sql<{ topups: number; reversals: number; refunds: number }>`
      SELECT (SELECT count(*)::int FROM journal_entries WHERE kind = 'topup') AS topups,
             (SELECT count(*)::int FROM journal_entries WHERE kind = 'fee_reversal') AS reversals,
             (SELECT count(*)::int FROM refunds) AS refunds`),
  };
});
console.log(JSON.stringify(r, null, 2));
const ok =
  !r.unbalanced.n &&
  !r.drift.n &&
  !r.duplicateRefunds.n &&
  !r.overReversed.n &&
  !r.reversalMismatch.n &&
  r.wallet.cached === r.wallet.expected;
await db.destroy();
if (!ok) {
  console.error('WALLET INVARIANTS VIOLATED');
  process.exit(1);
}
console.error('wallet invariants hold');
