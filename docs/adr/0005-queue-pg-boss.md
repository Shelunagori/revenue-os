# ADR-0005: Job queue on Postgres with pg-boss (and when to move to Redis/BullMQ)

- Status: Accepted (fixed decision). Implemented in Phase 2/3.

## Context

We need delayed and retried jobs (send SMS in 15 min, call at 9:00 local time, retry webhooks). Render free has no background worker type. Upstash Redis free has a daily command cap that idle BullMQ polling burns through.

## Decision

pg-boss on the same Neon Postgres. The worker runs inside the API process.

**pg-boss must use Neon's DIRECT connection string, not the pooled (PgBouncer) one.** pg-boss relies on session features (`LISTEN/NOTIFY`, advisory locks, long-lived sessions) that PgBouncer transaction pooling breaks. The API's request traffic stays on the pooled endpoint (`DATABASE_URL`). The worker gets its own small direct pool (`QUEUE_DATABASE_URL`, max ~3 connections) to stay within Neon's direct-connection limit.

**Least privilege:** pg-boss connects as a dedicated `queue_user` role. That role owns the `pgboss` schema (created by migration 0003; pg-boss runs with `createSchema: false`) and has **no** privileges on `public`: no table reads, no definer functions, no CREATE. It is not superuser, CREATEDB, CREATEROLE or BYPASSRLS. Tests assert it cannot read any tenant table. Business writes from jobs still go through `app_user` with the tenant context, so RLS applies in the worker too.

Bonus: jobs can be enqueued in the same transaction as the business write (transactional outbox for free).

## When we move to Redis/BullMQ

Any one of these:

1. Sustained more than ~200-500 jobs/s, or queue tables bloating faster than autovacuum keeps up.
2. Job latency p95 above ~1 s caused by polling or lock contention.
3. Queue load measurably hurting OLTP queries on the primary.
4. We need rate-limited groups per merchant or per Twilio number, or priority lanes BullMQ gives natively.
5. Budget exists for a dedicated worker service and a managed Redis.

The migration path: keep a `Queue` interface (`enqueue`, `schedule`, `work`) so the backend swaps without touching business code.
