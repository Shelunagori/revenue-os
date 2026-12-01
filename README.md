# Revenue OS

The platform layer for cart recovery at 1,000+ merchants: checkout ingestion, consent-aware SMS → AI voice → human orchestration, compliance (consent, STOP, quiet hours), and a double-entry prepaid wallet. It is a portfolio POC, built in phases. **Phases 1–4 (foundation, ingestion, orchestration + compliance, AI voice + human closers) are done.**

- Architecture: [docs/architecture.md](docs/architecture.md)
- Decisions: [docs/adr/](docs/adr/) · [docs/decisions-log.md](docs/decisions-log.md) · [docs/pending.md](docs/pending.md)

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

## "Server is waking up"

The API runs on Render's free tier, which sleeps after ~15 min idle. The first request then takes 30-60 s. Every page checks `/health`. If it doesn't answer within 2 s, a "Server is waking up, few seconds..." popup appears and closes itself once the API is up. To keep it warm during a review window, add a free [UptimeRobot](https://uptimerobot.com) HTTP monitor on `https://<your-api>.onrender.com/health` every 5 minutes.

## Deploy (free tiers)

- **Neon:** create a project. Use the **direct** URL as `DATABASE_URL_OWNER` and run `db:bootstrap`, `db:migrate`, `db:seed` once. Set the API's `DATABASE_URL` to the **pooled** URL with user `app_user`.
- **Render:** web service, root `apps/api`, build `pnpm install && pnpm --filter @revenue-os/api... build`, start `node dist/server.js`. Env: see `apps/api/.env.example`, `TRUST_PROXY=true`, `CORS_ORIGINS=https://<web>.vercel.app`.
- **Vercel:** root `apps/web`, env `API_URL=https://<api>.onrender.com`.

## License

MIT
