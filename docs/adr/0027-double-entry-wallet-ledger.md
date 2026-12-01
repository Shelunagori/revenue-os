# ADR-0027: Double-entry prepaid wallet ledger

- Status: Accepted (Phase 5)

## Model

Per tenant, three accounts in the tenant's **billing currency** (USD default, fixed when the accounts are created):

| account            | meaning                                               |
| ------------------ | ----------------------------------------------------- |
| `merchant_wallet`  | prepaid balance; negative = debt                      |
| `platform_revenue` | our earned fees                                       |
| `topup_clearing`   | money coming in from Shopify bill / simulated top-ups |

Every movement is one `journal_entry` with **two postings that sum to zero**, in integer minor units:

| entry                 | wallet  | counter                |
| --------------------- | ------- | ---------------------- |
| top-up                | +amount | topup_clearing −amount |
| fee (credited order)  | −fee    | platform_revenue +fee  |
| fee reversal (refund) | +part   | platform_revenue −part |

## Invariants enforced by Postgres, not just app code

- **Balanced:** a `DEFERRABLE INITIALLY DEFERRED` constraint trigger checks, at COMMIT, that each entry has ≥ 2 postings and sums to 0. An entry without postings also fails.
- **Append-only:** triggers reject UPDATE/DELETE on entries and postings, even for the owner. Corrections are reversing entries.
- **Balance cache can't drift:** `ledger_accounts.balance_minor` is changed only by a `SECURITY DEFINER` AFTER-INSERT posting trigger. `app_user` has **no UPDATE** on `ledger_accounts`. The same trigger enforces that a posting's tenant and currency match the account. A test checks cache == Σ postings for every account.
- **Idempotent:** `UNIQUE (tenant_id, idempotency_key)` (`topup:<id>`, `fee:<order>`, `refund:<source>:<refund id>`). A replay posts nothing.
- **Concurrency:** posting to an account takes its row lock via the balance update. The wallet posting is always written first, so every transaction locks in the same order (no deadlocks). Tested with 50 concurrent fee postings, 25 of them replays: no lost update, no double charge. Phase 7 adds a k6 race test.
- **Debt is allowed by design** (user decision 4). We don't check `balance ≥ 0` on fees; the wallet guard is on _contact_, not on charging.

## Why not a balance column with `UPDATE ... SET balance = balance - fee`?

There'd be no audit trail, no reversals, no idempotency, and drift is undetectable. A ledger also gives us statements, refunds and reconciliation for free.
