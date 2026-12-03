# CLAUDE.md: rules for every session on revenue-os

Public portfolio POC for a Founding CTO application at iSellForYou (cart recovery for ecommerce: Shopify app that texts abandoned checkouts, AI voice "AISFY" + human closers, calls only with consent and 9:00-21:00 customer local time, prepaid wallet debited by their share of each credited order). This repo is the **platform layer** that scales that to 1,000+ merchants. Goal: show real engineering and system design, not just code.

## Working rules (strict)

- **Plan first.** No code until the user approves the plan for the phase.
- **Unclear → ask.** Never decide silently. Small decisions taken alone go into `docs/decisions-log.md`, marked **(vetoable)**.
- **Stop and ask only** for decisions that change scope, security, data model or cost.
- **Never commit or push** unless explicitly asked. One commit per phase.
- **Tests first:** failing test → code → run → fix → repeat.
- **Out of scope:** report it, add it to `docs/pending.md`, do not fix it.
- **End of phase:** stop and report what was built, test results by name, decisions taken, and pending additions. Then propose the next phase plan and wait.

## Fixed decisions (see docs/adr/)

- Turborepo + pnpm monorepo: `apps/web` (Next.js App Router), `apps/api` (Fastify, TS), `packages/shared` (Zod schemas + types), `packages/config`.
- **Zero budget, free tiers only:** Vercel (web), Render free (api), Neon Postgres free, Twilio trial, Shopify Partner + dev store.
- Queue: **pg-boss on Postgres**, worker inside the api process, using Neon's **DIRECT** connection (not pooled). ADR-0005 says when to move to Redis/BullMQ.
- LLM: provider interface, `LLM_PROVIDER=groq|cloudflare|gemini` (default groq).
- Auth: JWT access token (15 min, memory only) + rotating opaque refresh token in an httpOnly Secure SameSite=Strict cookie. Reuse revokes the family. argon2id.
- Next.js rewrites proxy `/api/*` to Render, so the browser is always same-origin.
- Security: Zod on every input (`.strict()`), rate limiting, helmet, CORS allowlist, **Postgres RLS** for tenant isolation, append-only audit log, secrets only in env, Shopify HMAC + Twilio signature verification on webhooks.
- `GET /health`; web shows "Server is waking up, few seconds..." if /health takes > 2 s.
- Demo login (`demo@revenue-os.dev`); big realistic seed in Phase 6.
- Twilio trial → **simulated mode** runs the same flows with a fake provider, shown live in the UI.
- Roles: `owner | admin | agent | platform_admin`. `platform_admin` has no tenant. Cross-tenant access only through explicit, audited `platform_*` DB functions.
- Data: Kysely + plain-SQL migrations (node-pg-migrate). API coverage threshold 80%.

## Engineering invariants

- The API connects as `app_user` (not owner, not BYPASSRLS). Every tenant query goes through `withContext(db, {tenantId, userId}, fn)`.
- **Every new tenant table:** `tenant_id` column + `ENABLE ROW LEVEL SECURITY` + policy + grants + an RLS test proving cross-tenant reads and writes fail.
- New cross-tenant capability = a new `platform_*` SECURITY DEFINER function that re-checks the actor, requires a reason and audits. Never widen a policy.
- API contracts live in `packages/shared` as Zod schemas. Server and client both import them.
- Audit writes happen in the same transaction as the change (`lib/audit.ts`).
- Money: integer minor units everywhere (`lib/money.ts`), never floats. Ledger (Phase 5) is double-entry.
- Webhooks: verify the signature over the **raw body** before parsing; persist to the `webhook_events` inbox (idempotent), ack fast, process in the worker. Never put business logic in the request.
- Upserts from external sources are **versioned** (`source_updated_at`, strictly newer wins); `completed` is terminal (ADR-0016).
- PII (email/phone) never in logs or stored errors: use `lib/pii.ts`. Credentials (tokens, secrets) always encrypted with `lib/crypto.ts`.
- Test fixtures never contain a real-format secret literal (`shpat_…`, `sk_…`, Twilio `AC…`, `whsec_…`, JWTs, etc.): build fake values at runtime (e.g. `['shpat', 'x'.repeat(32)].join('_')`), so secret scanners and push protection never see one.
- External APIs behind ports (`ShopifyClient`, `Queue`, `SmsProvider`) so tests use fakes.
- **No contact without explicit per-channel consent**, always via `effectiveConsent()`: ledger (latest by `occurred_at`) + merchant voice attestation − suppression list and only 09:00–21:00 customer local time. Re-check both at send time.
- Sends are at-most-once through `outbound_messages` (unique per journey+step). Never call a provider inside a DB transaction.
- Time-dependent code takes `now` as a parameter; tests use fixed instants.
- Holdout journeys are never contacted but are always tracked.
- Voice: the AI disclosure is fixed text and always first; the model only requests actions, effects go through the same consent/quiet-hours gates; no card data on calls; no voicemail.
- Money moves **only** through `postEntry()` (balanced, idempotent, append-only; DB triggers enforce it). Never update balances directly. Store FX details on the entry.
- Billing credits only with evidence before the order (human link click / our code / answered call) inside 72 h; never holdout.
- UI follows docs/design.md: colours only via the CSS-variable tokens (light + dark, no hex in components); one primary action per view; colour always with a word; plain-language copy; shopper times in their zone; lists are keyset-paginated with filters/sort/range in the URL and loading/empty/error states; axe-clean in both themes on desktop and mobile. Demo accounts are read-mostly (`denyDemo` on destructive routes).
- Seed changes must keep `verifySeed()` green (it re-checks every business invariant).
- Redaction erases PII everywhere; only opted-out phones survive as HMAC(pepper, phone) in `suppression_list` (ADR-0023).

## Roadmap

1. Foundation ✅ 2. Ingestion ✅ (Shopify + generic webhook, idempotency, out-of-order events) 3. Orchestration + compliance (SMS → AI voice → human, consent ledger, STOP, quiet hours) 4. Voice agent + human handoff 5. Double-entry wallet ledger + holdout-based incremental attribution 6. Dashboard UI + big seed 7. Proof: tests, k6 (incl. concurrent wallet race), README ✅

## Commands

```
pnpm db:up                       # local Postgres 16 on :5433 (docker compose)
pnpm --filter @revenue-os/api db:bootstrap && pnpm db:migrate && pnpm db:seed
pnpm dev                         # web :3000, api :4000
pnpm lint && pnpm typecheck && pnpm test
```
