# Pending / out of scope

Things noticed during a phase but deliberately not done. Each item names the phase where it most likely lands.

## From Phase 1

- **Rate limit store is in-memory:** fine for one Render instance. Needs a shared store (Postgres or Redis) once we scale out. Phase 7 / scale-out.
- **Proxy hop and client IP:** behind Vercel rewrite → Render, `X-Forwarded-For` has two hops. `TRUST_PROXY=true` trusts all hops. Should be pinned to a hop count once the real chain is verified on deploy. At deploy.
- **Password reset, email verification, user invites, role management:** not in the Phase 1 scope. Invites before Phase 6.
- **Account lockout / progressive delays** per account (beyond per-IP rate limit). Phase 7 hardening.
- **Refresh token cleanup job:** expired/revoked rows accumulate. Add a pg-boss cron in Phase 2/3.
- **Kysely types are hand-written:** consider `kysely-codegen` from the live schema in CI to catch drift.
- **CSP for the web app:** only baseline headers set; a nonce-based CSP once the UI stabilizes. Phase 6.
- **Session listing / "log out everywhere"** UI. Phase 6.
- **JWT secret rotation** (`kid` + two active keys). Phase 7.
- **zod 4 deprecations:** `z.string().email()` still works but is deprecated in favor of `z.email()`. Cosmetic.

## From Phase 2

- **Shopify install from the Shopify admin / App Store** (no tenant yet): embedded app + session-token exchange + "link to existing merchant" flow. Phase 6.
- **Expiring offline access tokens** (Shopify's newer token model with refresh). Before production.
- **Customer data export** for `customers/data_request`: generate a JSON export and notify the merchant (we only record the request and counts now). Phase 6.
- **Inbox payload retention:** purge or trim `webhook_events.payload` after N days (PII minimization). Moved to Phase 7.
- **Webhook key rotation** with overlap (two active secrets). Phase 7.
- **Encryption key rotation** (`v2:` ciphertexts, lazy re-encrypt). Path in ADR-0018.
- **Multi-currency presentment:** we store the presentment currency/total. Shop-currency totals for reporting are not stored yet. Phase 5.
- **Generic customers without id** are keyed by email or phone, so the same person with two different emails becomes two customers. Identity resolution is later.
- **Real dev-store run:** the OAuth flow is built and contract-tested with a fake Shopify. Running it end to end needs your Partner app credentials + a public tunnel for webhooks (README steps).

## From Phase 3

- **Shopify Checkout UI extension** for separate, explicit voice consent (today voice comes from the merchant attestation + SMS consent).
- **Dedicated sender numbers per tenant** (or a Messaging Service with sender pool) instead of the shared trial number. Inbound routing then becomes exact.
- **Generic-store discount redemption:** local codes are issued in SMS 2, but a generic merchant has no API to validate them at checkout yet (`GET /api/v1/discounts/:code` + webhook). Phase 6.
- **Cart-value threshold currency:** `human_threshold_minor` is compared in the cart's currency. Could now reuse the ECB conversion (Phase 6).
- **Twilio Advanced Opt-Out** must be disabled on the messaging service (we send our own confirmations). Document in deploy steps.
- **SSE through the Vercel rewrite:** works locally. Verify streaming isn't buffered on Vercel at deploy; the client already falls back by reconnecting every 2 s.
- **PII_PEPPER rotation** (dual-hash lookup during rotation); suppression is per tenant, so consider a platform-wide do-not-contact list.

## From Phase 4

- **LLM data terms before real traffic:** Gemini free tier may use prompts for product improvement; use a paid tier / DPA (EU). Groq/Cloudflare: verify current terms. Verify default model ids (env `LLM_MODEL`) at deploy.
- **Locale per customer (German etc.):** English only by decision (Phase 6). A German phone should get German STT/TTS and copy (and SMS templates).
- **Warm transfer** (AI → live closer on the same call via `<Dial>`) instead of a callback task, when closers have presence/availability.
- **Retry policy for unanswered AI calls** (today: one attempt; `no_answer` closes the task).
- **Closer phone on profile** (today entered per bridge, not stored) + closer presence/availability.
- **Call recording**: intentionally none (consent + storage); transcripts only.
- **Streaming voice** (ADR-0024 triggers).
- **Per-turn latency metrics** (STT→reply) to drive the ADR-0024 decision. Phase 7.

## From Phase 5

- **Revenue CI** in the incrementality report (bootstrap / delta method); today the revenue lift is a point estimate.
- **Platform-level pooled incrementality** across merchants (platform_admin, audited path).
- **Statements / invoices** (monthly PDF per merchant from the ledger) and reconciliation of Shopify charges vs `topup` entries.
- **Billing currency other than USD** for Shopify charges (Billing API supports some merchant currencies). Today USD.
- **Auto top-up** (threshold-based) and low-balance email/SMS to the merchant.
- **Fee on order edits** (an order total increased after crediting): today the fee is fixed at credit time; only refunds adjust it.
- **ECB outage:** if no rate arrives for days, credits stay pending (safe). Add an alert.
- **Link click by forwarding** (the customer forwards the SMS) counts as a click; acceptable, noted.
- **k6 concurrent wallet race test** (Phase 7).

## From Phase 6

- **Debt state in the seed:** the seed keeps every merchant funded (one runs low) because a correct debt scenario would require pausing later contacts inside the simulation; debt is shown live instead.
- **Seed scale vs Neon free tier:** ~20k checkouts ≈ 120–160 MB with indexes; re-check size before increasing.
- **Journey list pagination/filters UI** (API has status + limit; add search by order id, date range).
- **Agent profile + presence** for closers (phone stored, availability), see Phase 4 note.
- **Operator: pooled incrementality across merchants** with CI (Phase 5 note) and CSV export.
- **Visual regression snapshots** in CI (axe gate done in Phase 7).
- **Refresh-token rate limit** now 6× login per IP; revisit with per-user limiting behind the proxy.
- **Free-tier smoke not run yet**: nothing is deployed. Run `k6/smoke-free-tier.js` after deploy (docs/deploy.md §8) and add the numbers, labelled "free tier, not representative".
- **CI workflow not run on GitHub yet** (nothing pushed). CI k6 numbers will be on 2-vCPU runners, roughly half of the laptop numbers.
- **SSE fan-out** via LISTEN/NOTIFY instead of per-tab polling; also verify Vercel doesn't buffer the stream (docs/scaling.md §6).
- **A2P 10DLC / per-merchant numbers** before any real multi-merchant SMS (docs/scaling.md §1).
- **Shared rate-limit store** (Postgres/Redis or edge) once there is more than one API instance.
- **Split worker service + data retention/partitioning** (docs/scaling.md §2, §4).
- **`dedupeEquivalent` (quiet-hours.ts) reads the current year from the wall clock** to group zones by their Jan/Jul offsets. Not time-of-day dependent; it should take `now` like the rest of the module.
- **Clock-matrix CI job**: run `FAKE_NOW=… pnpm test` at night/evening/DST instants in CI (local only for now; Postgres `now()` is not shifted by the shim).
- ~~**Overview API has no shared Zod schema**~~ done in the UI redesign (`OverviewResponse` in `packages/shared`).
- **Shopper time zone for multi-zone numbers**: lists show the first zone the gate checks; a shopper with an unknown state in a multi-zone country may see a label off by an hour or two (the gate itself checks all zones).
- **UI talk (after deploy), raised on production:**
  - Operator "Reset demo store" gives no visible feedback: no busy state while it runs (~10-30 s on Render) and no clear success message, so it looks like nothing happened.
  - Operator "Show merchants" renders the whole list at once: no loading state (skeleton/shimmer) and no pagination or search.
  - Overview chart: the "Still maturing" label is drawn under the bars, so a tall bar can cover it ("S█ maturing").
- ~~**Pre-existing red** `seed.test.ts > demo isolation > creation layer`~~ fixed (RD-20): the wall-clock bound vs the injected clock; proven by reverting the demo guard.
- **UI redesign follow-ups (2026-12-03):**
  - The three "UI talk" items above are resolved by the redesign: Reset has a busy state and a success message; Show merchants has skeletons, search, sort and paging; the chart has a legend and shades maturing days without an overlapping label.
  - Multi-store switcher (D7 ships a single store; the menu is ready for more).
  - Server-side export jobs for full lists (CSV is limited to the rows on screen).
  - Live nav counts (pushed, not loaded on navigation).
  - Paginated SQL `platform_merchants_page()` replacing the in-memory operator paging (RD-01) past ~1,000 merchants.
  - Docked journey drawer on wide screens (RD-02).
  - Bulk actions on selected rows (selection exists; no bulk action is defined yet).
  - Set `LINK_BASE_URL`/`APP_URL` to the Vercel URL on Render and re-seed/reset the demo, so stored demo texts carry the public link (RD-19).
- Shopify: consider moving webhook subscriptions to app-specific `[[webhooks.subscriptions]]` in `shopify.app.toml` (deployed with `shopify app deploy`), keeping install-time registration only as a fallback.

## From the /architecture page

- **Dashboard read-path regression (measured, not optimised).** k6 dashboard mix (30 VUs, 60 s, fresh local DB, `NODE_ENV=production`, median of 3): p95 ~134 ms, ~450–600 req/s. Same machine, same day, the Phase 7 code (`4ace329`, own fresh DB + its own seed): p95 46–54 ms, 1,030–1,230 req/s. Findings so far:
  - Not environment alone: the old code is ~2.5× faster on the same machine today. (The machine does explain the gap between today's old-code numbers and the README's original 37 ms.)
  - Not lock contention: the mix is read-only.
  - Not pool size: `createDb` max = 10 in both versions.
  - Not background work: both APIs idle at ~2–4% CPU; no new per-request hook or plugin in `app.ts`/`plugins/` since Phase 7.
  - Where: unloaded median per request, old → new: `/overview` 13.0 → 25.8 ms, `/journeys?limit=25` 2.7 → 6.0, `/billing/credits` 2.8 → 4.2, `/calls` 3.2 → 5.3, `/human-queue` 2.2 → 3.4, `/billing/wallet` 1.9 → 2.2. `overview/routes.ts` grew +219 lines since Phase 7; lists gained total counts (`lib/paging.ts`).
  - Not yet done: per-request query count (statement logging was swamped by pg-boss polling: needs `log_line_prefix` with `%d` or `pg_stat_statements`), `EXPLAIN (ANALYZE, BUFFERS)` of the new overview and count queries, then an index or a cached count.
- **Wallet race and webhooks are not regressed:** the Phase 7 code on the same machine was as slow or slower (race p95 266–365 ms vs 113–207 now; webhooks 97–101 vs 85–99). The README's original 52–69 ms / 39 ms were from a quieter machine. The wallet race is only 801 requests (~1 s), so its p95 is noisy; a longer race would give a steadier number.
- **Flaky API test:** `logging-queue.test.ts` › "works jobs in batches: one failing job does not fail (or re-run) its siblings" waits at most 10 s (40 × 250 ms) for pg-boss to retry the failing job; under machine load (a concurrent `next build`) the retry came later and it saw 1 attempt instead of ≥ 2. Passed 5/5 in isolation and in the next full run. Fix: wait on the retry with a longer deadline, or set the job's retry delay explicitly in the test.
