# ADR-0016: Webhook idempotency and out-of-order events

- Status: Accepted (Phase 2)

## Context

Shopify delivers at least once and does not guarantee order. Retries reuse the same `X-Shopify-Webhook-Id`. A `checkouts/update` can arrive before `checkouts/create`, and an `orders/create` before the checkout it completes. Generic senders behave the same way.

## Decision

**Idempotency (at the edge).** The inbox has `UNIQUE (tenant_id, source, external_id)`:

- Shopify: `external_id = X-Shopify-Webhook-Id`, which is stable across retries of one delivery.
- Generic: `external_id = event.id`, chosen by the sender and namespaced per tenant.
  `INSERT ... ON CONFLICT DO NOTHING` returns nothing for a duplicate, so it is acked and no job is enqueued. Tested with 8 concurrent identical deliveries, which produce exactly one row.

**Ordering (in the model).** Each entity carries a version, `source_updated_at` (Shopify `updated_at`, generic `occurred_at`).

1. An upsert applies only if `EXCLUDED.source_updated_at > existing`. Equal means a replay (no-op), older means out of order (ignored).
2. `completed` is **terminal** for a checkout. No later event, however new, reopens it.
3. An order that arrives before its checkout creates a **placeholder** checkout (`status=completed`, `source_updated_at = NULL`). The real checkout data fills it in later, and the status stays completed.
4. Customer contact merges with `COALESCE`: newer non-null wins, null never erases.

**Proof.** A test feeds `checkouts/create`, `checkouts/update` and `orders/create` in all 6 permutations and asserts an identical final state.

**Processing idempotency.** The worker locks the inbox row (`SELECT ... FOR UPDATE`) and skips rows already `processed`/`ignored`/`failed`, so a job delivered twice by the queue is harmless.

## Consequences

- We trust the source's clock for ordering within one entity. Clock skew across entities doesn't matter.
- If a source sends two different states with the _same_ timestamp, the first one wins. That's acceptable; Shopify timestamps have sub-second precision in practice.
