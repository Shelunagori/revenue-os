# Scaling to 1,000 merchants

What the k6 numbers say, what breaks first on the way from a 25-store demo to 1,000 merchants, and the fix for each.

## Measured (k6, Phase 7)

Setup: one Node.js process (API + pg-boss worker + crons), production builds, Postgres 16 in Docker, Apple M4 laptop, ~20k-checkout seeded DB. CI runs the same scripts on GitHub's 2-vCPU runners (expect roughly half).

| Scenario                                   | Load                                                                                                                                                      | Result                                                                                                                                                        |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Wallet race** (`k6/wallet-race.js`)      | 200 concurrent top-ups (20 VUs) + 600 refund webhooks (50 VUs; every refund delivered ~1.5×, two overlapping partial refunds per order) on **one** wallet | 1,500–1,700 req/s, p95 52–69 ms, **0 errors**. `k6-verify`: 0 unbalanced entries, 0 cache drift, 0 duplicate postings, 0 over-reversals, wallet = Σ postings. |
| **Ingestion burst** (`k6/webhooks.js`)     | 800 signed webhooks/s for 30 s (20% duplicates, out-of-order timestamps)                                                                                  | 24,001 accepted, p50 1.2 ms, **p95 39 ms**, p99 53 ms, 0 errors                                                                                               |
| **Worker drain** (`k6-drain`)              | 12,914-event backlog                                                                                                                                      | **~200 events/s** with one worker process                                                                                                                     |
| **Dashboard read mix** (`k6/dashboard.js`) | 30 VUs on overview / journeys / billing / calls / human queue                                                                                             | **1,610 req/s, p95 37 ms**, 0 errors                                                                                                                          |
| Free-tier smoke (`k6/smoke-free-tier.js`)  | 3 VUs, 30 s against Render free + Neon free                                                                                                               | **Free tier, not representative**: run after deploy; numbers depend on cold starts and CPU throttling.                                                        |

**Two bottlenecks were found and fixed by these runs:**

- **Worker throughput: 0.5 → ~200 events/s.** pg-boss defaulted to one job per 2 s poll. It now fetches batches of 25, runs 4 in parallel and reports a per-job result, so one bad job doesn't fail its siblings (tested).
- **Overview endpoint: 500 ms → 13 ms; dashboard: 69 → 1,610 req/s.** The `credits` table had no index on `journey_id`, so the fees-in-cohort join became a nested-loop scan at seed scale. Migration 0009 adds the missing read-path indexes.

## Capacity math for 1,000 merchants

Assumptions (state them, then check against ISFY's real distribution):

| quantity                               | value                                                                     |
| -------------------------------------- | ------------------------------------------------------------------------- |
| abandoned checkouts / merchant / month | 3,000 (median store; long tail is heavy)                                  |
| total                                  | 3 M / month ≈ 100 k / day ≈ **1.2 / s average**                           |
| peak factor                            | ×10 on a normal busy evening, **×30 on Black Friday** → 12–35 checkouts/s |
| queue jobs per checkout                | ~10 (3 webhooks + ~4 journey steps/sends + billing/tag)                   |
| SMS per checkout                       | ~1.4 (2 texts × ~70% SMS consent) → 140 k SMS / day                       |
| calls per checkout                     | ~0.3 (voice consent × reachable × not bought yet) → 30 k calls / day      |

| resource         | average                                                              | Black Friday peak | one instance today        | verdict                     |
| ---------------- | -------------------------------------------------------------------- | ----------------- | ------------------------- | --------------------------- |
| webhook accepts  | ~4 / s                                                               | ~110 / s          | 800 / s (p95 39 ms)       | ✅ fine                     |
| queue jobs       | ~12 / s                                                              | ~350 / s          | ~200 / s                  | ⚠️ **first thing to break** |
| dashboard reads  | low                                                                  | ~50 / s           | 1,600 / s                 | ✅ fine                     |
| SMS sends        | 1.6 / s                                                              | ~50 / s           | 1 shared number ≈ 1 msg/s | ❌ **breaks immediately**   |
| Postgres storage | ~8 KB / checkout incl. events, messages, ledger → **~24 GB / month** |                   | Neon free 0.5 GB          | ❌                          |

## What breaks first, and the fix

1. **Shared Twilio number (breaks first, and is also a compliance issue).**
   - One US long code sends ~1 msg/s and is shared by every merchant. Inbound STOP routing is "every tenant that texted this phone" (ADR-0022).
   - **Fix:** Twilio Messaging Service with a sender pool per merchant, A2P 10DLC brand + campaign registration per merchant (or toll-free verification), and per-tenant numbers so inbound routing is exact. Add a per-merchant send queue with a rate limit so one store can't starve the others.

2. **pg-boss throughput (~200 jobs/s on one process).**
   - Black Friday needs ~350/s.
   - **Fix (in order):**
     - Run the worker as its own service with 2–4 instances. pg-boss uses `SKIP LOCKED`, so workers scale horizontally with no code change.
     - Move the per-minute ticker's cross-tenant scans to partial indexes; they already exist for `journeys_due`, `messages_due` and `call_tasks_due`.
     - Move to Redis/BullMQ when we hit ADR-0005's triggers: sustained > 500 jobs/s, queue tables bloating faster than autovacuum, or a need for per-merchant rate-limited groups.

3. **In-memory rate limiter.**
   - Per process: with N instances the effective limit is N×, and Render restarts reset it.
   - **Fix:** a shared store (Postgres for low volume, Redis/Upstash for high volume), or rate-limit at the edge (Cloudflare / Vercel). Also key the auth limit by `TRUST_PROXY`-correct client IP plus account.

4. **Neon limits.**
   - Free tier: 0.5 GB storage, autosuspending compute (cold queries), limited direct connections (pg-boss needs direct ones).
   - **Fix:**
     - Paid plan with always-on compute.
     - Storage policy: purge `webhook_events.payload` after 30 days, `journey_events` after 13 months, transcripts already 30 days.
     - Partition `journey_events`, `outbound_messages` and `webhook_events` by month.
     - A read replica for dashboards and the operator console.
     - Keep pg-boss on a small direct pool (3 per worker).

5. **Single instance (API + worker + crons in one process, on a sleeping free dyno).**
   - **Fix:**
     - Split into API (≥ 2 instances behind the load balancer) and worker service(s).
     - Crons stay safe: pg-boss `schedule` fires once cluster-wide.
     - Health checks and autoscaling on queue depth.

6. **Live timeline (SSE).**
   - Each open dashboard tab polls `journey_events` once a second. At 1,000 merchants × 2 tabs that's ~2,000 small queries/s.
   - **Fix:** one `LISTEN/NOTIFY` (or Redis pub/sub) fan-out per API instance, pushing to the connected tabs of that tenant. No per-tab polling.

7. **AI voice and LLM rate limits.**
   - Free LLM tiers cap requests per minute, and Twilio limits calls per second per account.
   - **Fix:**
     - A paid LLM tier with provider failover (the port already exists, ADR-0006).
     - A per-merchant call concurrency cap.
     - Streaming voice once ADR-0024's triggers are met.

## What does _not_ need to change

- Tenant isolation (RLS) and the ledger: correctness doesn't degrade with scale. The wallet race shows row-lock serialization on a single hot wallet at ~1,600 req/s, far above any single merchant's real traffic.
- Ingestion's inbox/idempotency design: horizontal by construction.
