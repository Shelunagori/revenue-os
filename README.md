# Revenue OS

The platform layer for cart recovery at 1,000+ merchants: checkout ingestion, consent-aware SMS → AI voice → human orchestration, compliance (consent, STOP, quiet hours), and a double-entry prepaid wallet. It is a portfolio POC, built in phases. **All 7 phases are done** (foundation, ingestion, orchestration + compliance, AI voice + human closers, wallet + attribution, dashboard + demo, proof).

- Live demo: [revenue-os-zeta.vercel.app](https://revenue-os-zeta.vercel.app) · Architecture: [animated system page](https://revenue-os-zeta.vercel.app/architecture) · [docs/architecture.md](docs/architecture.md)
- Decisions: [docs/adr/](docs/adr/) · [docs/decisions-log.md](docs/decisions-log.md) · [docs/pending.md](docs/pending.md)
- [Scaling to 1,000 merchants](docs/scaling.md) · [Deploy guide](docs/deploy.md) · [2-minute walkthrough](docs/walkthrough.md)

| Overview (light)                                         | Recovery (dark)                                         | Operator (light)                                         |
| -------------------------------------------------------- | ------------------------------------------------------- | -------------------------------------------------------- |
| ![Overview](docs/screenshots/overview-light-desktop.png) | ![Recovery](docs/screenshots/recovery-dark-desktop.png) | ![Operator](docs/screenshots/operator-light-desktop.png) |

Every page in light and dark, desktop (1440 px) and mobile (390 px), is in [docs/screenshots/](docs/screenshots/); regenerate with `BASE=http://localhost:3000 node apps/web/scripts/screenshots.mjs`.

## Architecture tour

```
Shopify / generic store ──signed webhook──▶ Fastify API ──▶ webhook_events inbox (idempotent, ack fast)
                                               │                    │
Browser ──same-origin /api/*──▶ Next.js ───────┘          pg-boss worker (same process, own DB role)
                                                                    │
                     checkouts ─▶ recovery journey: SMS +30m ─▶ AI call +2h ─▶ code +24h ─▶ measured +72h
                                   every step: effectiveConsent() + 09:00–21:00 local + wallet > 0, at send time
                                   10% holdout: never contacted, always tracked
                                                                    │
                     outbound_messages (at-most-once) ─▶ SmsProvider / VoiceProvider (Twilio or simulated)
                                                                    │
                     order ─▶ credit (link click / our code / answered call, ≤ 72 h) ─▶ postEntry() double-entry ledger
```

- **Tenant isolation in the database.** The API connects as `app_user` (no BYPASSRLS). Every query runs in `withContext()`, which sets the tenant for Row-Level Security. Cross-tenant reads exist only as audited `platform_*` SECURITY DEFINER functions that require a reason.
- **Webhooks:** signature checked over the raw body → inbox row → 200 in milliseconds → the worker processes. Out-of-order updates are versioned (strictly newer wins, `completed` is terminal).
- **Compliance is a gate, not a feature.** Consent ledger + merchant attestation − suppression list, quiet hours in the shopper's zone (DST-safe), STOP/START/HELP. All re-checked at send time, not just at scheduling.
- **Money:** integer minor units, a double-entry ledger whose balance, immutability and idempotency are enforced by Postgres triggers. Refunds reverse proportionally, and FX rates are stored on the entry.
- **Ports for everything external** (`ShopifyClient`, `SmsProvider`, `VoiceProvider`, `Queue`, LLM): tests use fakes, and demo tenants are forced onto simulated providers regardless of env.

## How we know it's correct

<!-- proof:start -->

Measured on 3 Dec 2026 at `a0ae71b+dirty`: **534/534** API unit + integration tests against real Postgres (coverage 97.5% lines / 85.7% branches; CI gate 80%) · **76/76** web unit tests · **25/25** Playwright tests (desktop + mobile, 11 axe WCAG 2.1 AA checks in the specs) · wallet invariants hold after every k6 race.
<!-- proof:end -->

| check                                                                                       | what it proves                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Unit + integration tests** against real Postgres (counts and coverage above; CI gate 80%) | business rules, webhooks, consent, quiet hours, billing                                                                                                                                                                                                                          |
| **RLS tests for every tenant table**                                                        | cross-tenant reads _and_ writes fail at the database, not just in code                                                                                                                                                                                                           |
| **Ledger triggers + tests**                                                                 | unbalanced, edited or deleted entries are rejected by Postgres itself                                                                                                                                                                                                            |
| **Seed verifier** (`verifySeed()`) over every generated merchant                            | after generating the demo data, it re-checks every invariant: no contact without consent, none in quiet hours, holdout never contacted, credits only with evidence before the order, ledger balanced, wallet = Σ postings, no orphan closer tasks. The seed fails if any breaks. |
| **k6 wallet race** + `k6-verify`                                                            | hundreds of concurrent top-ups and duplicated, overlapping partial refunds on **one** wallet leave 0 unbalanced entries, 0 drift, 0 double postings                                                                                                                              |
| **Demo isolation tests**                                                                    | a demo tenant never reaches Twilio (SMS, calls, bridge, send time), even with simulated mode off and Twilio configured; the demo operator only sees demo merchants                                                                                                               |
| **Playwright** (desktop + mobile, axe WCAG 2.1 AA) on every push                            | the demo flows work in a real browser and stay accessible                                                                                                                                                                                                                        |
| **gitleaks** over the full git history on every push                                        | no secret ever committed                                                                                                                                                                                                                                                         |

### About the demo data

The demo store is fictional and generated by the seed. Two choices shape its story, and they are on purpose:

- **Stores grow.** Checkouts ramp up about 20% a week over the 60 days, like a store that installed the app two months ago.
- **The demo store is a bit bigger than average** (about 1.5x the carts of a typical store), so its pages have enough data to read well.
- **The demo store's headline is picked, not just modelled.** Order values are noisy, so "Recovered this week" could still come out below last week. The seed tries up to 20 fixed variants of the demo store and keeps the first one that is up and has a few shoppers waiting for a closer (`simulateDemoMerchant`). Every variant is a full simulation, and `verifySeed()` checks it like the other 24 stores. The other stores are not picked.

None of this touches the product code: the dashboard computes the same numbers from whatever is in the database.

## Load results (k6)

Generated by `pnpm arch:facts` from the latest `k6/bench.sh` run (same source as the /architecture page; never edited by hand). Each scenario runs 3 times against a fresh local database with `NODE_ENV=production`; the table shows the median. Capacity math: [docs/scaling.md](docs/scaling.md).

<!-- k6:start -->

Measured on 3 Dec 2026 at `a0ae71b+dirty`.

| scenario                                      | throughput (median) | p95 (median) | errors | runs |
| --------------------------------------------- | ------------------- | ------------ | ------ | ---- |
| Wallet race (top-ups + refunds on one wallet) | 1,094 req/s         | 133 ms       | 0.00%  | 3    |
| Signed webhook ingestion                      | 800 req/s           | 88 ms        | 0.00%  | 3    |
| Dashboard read mix                            | 521 req/s           | 134 ms       | 0.00%  | 3    |
| Wallet invariants after the race              | Hold in every run   |              |        |      |

<!-- k6:end -->

Dashboard p95 rose from ~50 ms (Phase 7) to ~130 ms after the redesign's extra queries; measured, tracked in [pending.md](docs/pending.md), not yet optimised.

Run locally (API started with high rate limits, e.g. `RATE_LIMIT_GLOBAL_PER_MIN=1000000 RATE_LIMIT_AUTH_PER_MIN=100000`):

```bash
ENV_FILE=/abs/path/to/api.env API_URL=http://host.docker.internal:4000 ./k6/bench.sh   # 3 runs of each scenario
pnpm arch:facts   # updates this table and the page
```

End-to-end: `pnpm --filter @revenue-os/web e2e` (with the API and web running).

## Stack

Turborepo + pnpm · Next.js 15 (Vercel) · Fastify 5 (Render) · Postgres 16 with Row-Level Security (Neon) · Kysely · Zod · Vitest. Zero budget, free tiers only.

## Run locally

```bash
pnpm install
pnpm db:up                                   # Postgres 16 on localhost:5433
cp apps/api/.env.example apps/api/.env
cp apps/web/.env.example apps/web/.env
pnpm --filter @revenue-os/api db:bootstrap   # creates the RLS-bound app_user role
pnpm db:migrate && pnpm db:seed
pnpm dev                                     # web http://localhost:3000 · api http://localhost:4000
```

Demo login: `demo@revenue-os.dev` / `demo-password-123`.

Tests (needs `pnpm db:up`): `pnpm test`. API coverage must stay ≥ 80%.

## Connect a Shopify dev store

1. In the Partner dashboard, create an app and copy its client id/secret into `SHOPIFY_API_KEY` / `SHOPIFY_API_SECRET`. Request **protected customer data** access (email, phone).
2. Fill in the URLs in `apps/api/shopify.app.toml` (redirect: `<APP_URL>/api/v1/integrations/shopify/callback`, compliance webhooks: `<WEBHOOK_BASE_URL>/webhooks/shopify`) and `shopify app deploy`, or mirror them in the dashboard.
3. Locally, expose the API for webhooks, e.g. `cloudflared tunnel --url http://localhost:4000`, and set `WEBHOOK_BASE_URL` to the tunnel URL.
4. Dashboard → _Shopify_ → enter `your-dev-store.myshopify.com` → **Connect Shopify**.

Non-Shopify stores: see [docs/generic-webhook.md](docs/generic-webhook.md).

## Recovery journeys and simulated mode

Every tenant starts in **simulated mode**: the real engine (consent ledger, quiet hours, holdout, outbox) runs end to end, but SMS go to a fake provider. Watch it on the dashboard's live timeline. Use **simulate customer reply** (try `STOP` or `can I talk to a person?`) and **fast-forward** to step through a 72 h journey in a minute.

Real SMS: set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`, and point the number's inbound webhook to `<WEBHOOK_BASE_URL>/webhooks/twilio/sms`. Disable Twilio Advanced Opt-Out (we send our own confirmations). Then turn off simulated mode in the journey settings. The trial only reaches verified numbers.

## AI voice and human closers

At +2 h (voice consent only) the dialer calls the customer. In simulated mode, open **Calls** on the dashboard: _Answer as customer_ (or _Send to voicemail_), then talk to the agent (`yes text me the link`, `is there a discount?`, `can I talk to a person?`, `stop calling me`). The agent always opens with the automated-assistant disclosure. Its LLM is set by `LLM_PROVIDER` (`groq` default; without a key a deterministic fallback agent runs). High-value carts and "talk to a person" go to the **Human closer queue**: claim (reveals the phone), record the outcome, or bridge the call through Twilio (`HUMAN_BRIDGE_ENABLED=true`). Real calls: Twilio trial + verified numbers. See ADR-0024–0026.

## Wallet, billing and incrementality

Prepaid, like iSellForYou: top up **$50 / $100 / $250 / $500** (Shopify stores pay on their Shopify bill via the Billing API in test mode; others use a simulated top-up). We bill **15%** (configurable) of each order credited to us: within 72 h of the checkout, after a human clicked our tracked link, used our code, or answered our call. Credited Shopify orders are tagged `revenue-os`. Refunds within 30 days reverse the fee proportionally. Orders in other currencies are converted with the day's ECB rate, stored on the ledger entry. At a zero balance, new contact pauses; fees for earlier contacts still apply (shown as debt). The **Incrementality** card compares treated vs the 10% holdout with a 95% CI (ADR-0027–0029).

## "Server is waking up"

The API runs on Render's free tier, which sleeps after ~15 min idle. The first request then takes 30-60 s. Every page checks `/health`. If it doesn't answer within 2 s, a "Server is waking up, few seconds..." popup appears and closes itself once the API is up. To keep it warm during a review window, add a free [UptimeRobot](https://uptimerobot.com) HTTP monitor on `https://<your-api>.onrender.com/health` every 5 minutes.

## Deploy (free tiers)

Step by step (Neon, Render, Vercel, UptimeRobot, Twilio, Shopify Partner app + dev store with a real OAuth run): [docs/deploy.md](docs/deploy.md).

## License

MIT
