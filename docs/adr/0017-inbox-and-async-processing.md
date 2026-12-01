# ADR-0017: Inbox pattern + pg-boss worker + sweeper

- Status: Accepted (Phase 2)

## Decision

1. **Receive:** verify the signature over the raw body → resolve the tenant → `INSERT` into `webhook_events` (the inbox) → commit → ack (Shopify expects 200 within 5 s). No business logic runs in the request.
2. **Enqueue after commit:** `ingest.process {eventId, tenantId}` with `singletonKey = eventId`.
3. **Sweeper:** a pg-boss cron (`* * * * *`) re-enqueues inbox rows still `pending` after 60 s. If the process dies between commit and enqueue, the event is still processed. We chose this over enqueuing inside the transaction because pg-boss runs as `queue_user` on the direct connection while the request runs as `app_user` on the pooled one, so they can't share a transaction.
4. **Process:** the worker runs inside the API process (ADR-0005). It uses `app_user` with the tenant context, so **RLS also applies in the worker**. It normalizes, upserts and marks the row `processed` or `ignored`, all in one transaction.
5. **Failures:** the handler throws, so pg-boss retries with exponential backoff (5 s base, 10 min cap). The row keeps `attempts` and a **PII-masked** `last_error`. After 5 attempts the status is `failed` and it stays visible at `GET /api/v1/ingestion/events?status=failed` and on the dashboard.

## Why an inbox table, not just the queue

- It is the idempotency record (unique key) and the audit trail of exactly what was received.
- Replay: fix a bug, reset `failed` rows to `pending`, and the sweeper reprocesses them.
- Tenant-scoped and RLS-protected, so merchants can see their own event stream.

## Consequences

- Raw payloads contain PII. Privacy webhooks scrub them, and retention is in pending.md.
- The queue runs as `queue_user` over the direct connection. That role can only touch the `pgboss` schema (ADR-0005).
