# Deploy guide (free tiers)

Web on **Vercel**, API + worker on **Render (free)**, database on **Neon (free)**, SMS/voice on **Twilio (trial)**, a **Shopify Partner** app on a dev store, and **UptimeRobot** to keep the API warm. Everything is free. The steps marked **🧑 you** need your accounts; nothing here can be automated from the repo.

Order matters: Neon → secrets → seed → Render → Vercel → UptimeRobot → Twilio → Shopify.

## 0. Before any push (🧑 you)

```bash
docker run --rm -v "$PWD:/repo" zricethezav/gitleaks:v8.21.2 git /repo --redact -v   # must say: no leaks found
```

CI runs the same scan on every push (job `gitleaks`).

## 1. Secrets (generate once, keep in a password manager)

```bash
openssl rand -base64 48   # JWT_SECRET
openssl rand -base64 32   # ENCRYPTION_KEY (must be exactly 32 bytes base64)
openssl rand -base64 48   # PII_PEPPER (never rotate casually; see ADR-0023)
openssl rand -hex 16      # APP_DB_PASSWORD
openssl rand -hex 16      # QUEUE_DB_PASSWORD
```

## 2. Neon (🧑 you)

1. Create a project (region close to Render, e.g. AWS us-east). Postgres 16.
2. Copy two connection strings for the owner role (`neondb_owner`):
   - **direct** (host without `-pooler`) → `DATABASE_URL_OWNER`
   - keep the **pooled** host (`-pooler`) for the app role below.
3. From your laptop, in `apps/api`:
   ```bash
   export DATABASE_URL_OWNER='postgres://neondb_owner:...@ep-xxx.us-east-2.aws.neon.tech/neondb?sslmode=require'
   export APP_DB_PASSWORD=... QUEUE_DB_PASSWORD=...
   pnpm db:bootstrap        # creates app_user + queue_user (RLS-bound, least privilege)
   pnpm db:migrate
   ```
   - Use `sslmode=verify-full` in every Neon URL (strict TLS; `require` is only an alias today and will get weaker in `pg` 9).
   - Neon's owner is not a superuser. Bootstrap only sets LOGIN + password, then **verifies** that neither role is superuser or can bypass RLS, create roles or create databases, and refuses to finish otherwise.
   - If Node times out connecting from your laptop (`ETIMEDOUT` on every address, while `nc -vz <host> 5432` succeeds), give each address more time: `export NODE_OPTIONS="--network-family-autoselection-attempt-timeout=2000"`. Node 22 tries each address for only 250 ms, which a cold, distant Neon compute can exceed. Render doesn't need this.
4. Build the two app URLs:
   - `DATABASE_URL` = `postgres://app_user:<APP_DB_PASSWORD>@<POOLED host>/neondb?sslmode=require`
   - `QUEUE_DATABASE_URL` = `postgres://queue_user:<QUEUE_DB_PASSWORD>@<DIRECT host>/neondb?sslmode=require` (pg-boss **must** use the direct host, ADR-0005)
5. **Seed locally against Neon** (never on Render):
   ```bash
   DATABASE_URL=<app_user pooled URL> PII_PEPPER=<same as Render> WEBHOOK_BASE_URL=https://<render-app>.onrender.com pnpm db:seed
   ```
   It prints the invariant check. It must end with `all invariants hold`. About 150 MB, within the 0.5 GB free tier.

## 3. Render (🧑 you)

New **Web Service** from the GitHub repo, **Free** plan.

| setting           | value                                                                                         |
| ----------------- | --------------------------------------------------------------------------------------------- |
| Root directory    | _(repo root)_                                                                                 |
| Build command     | `corepack enable && pnpm install --frozen-lockfile && pnpm --filter @revenue-os/api... build` |
| Start command     | `node apps/api/dist/server.js`                                                                |
| Health check path | `/health`                                                                                     |

Environment (see `apps/api/.env.example` for all options):

```
NODE_ENV=production
DATABASE_URL=<app_user pooled>          QUEUE_DATABASE_URL=<queue_user direct>
JWT_SECRET=...  ENCRYPTION_KEY=...  PII_PEPPER=...
APP_URL=https://<vercel-app>.vercel.app
WEBHOOK_BASE_URL=https://<render-app>.onrender.com
CORS_ORIGINS=https://<vercel-app>.vercel.app
TRUST_PROXY=true
LLM_PROVIDER=groq   GROQ_API_KEY=<optional; without it a deterministic fallback agent runs>
DEMO_LOGIN_ENABLED=true
```

Render free has no pre-deploy hook. **Run migrations from your laptop** (`pnpm db:migrate` with the owner URL) before deploying a release that adds one.

## 4. Vercel (🧑 you)

Import the repo → **Root Directory `apps/web`**, framework Next.js. Vercel detects pnpm workspaces; keep "Include files outside the root directory" on.

```
API_URL=https://<render-app>.onrender.com
```

Open the site → **Try as merchant**. The first request may show "Server is waking up"; that's Render free waking.

**Check SSE once** (pending item): open Carts, run `curl -N https://<vercel-app>/api/v1/journeys/stream` with a token and confirm events aren't buffered. The client reconnects every 2 s either way.

## 5. UptimeRobot (🧑 you)

1. Free account → **Add New Monitor** → HTTP(s).
2. URL `https://<render-app>.onrender.com/health`, interval **5 minutes**.
3. Optional: alert contact (email).

This keeps the free API awake during review windows. One always-on service uses ~744 of Render's 750 free hours per month. Pause the monitor when you don't need it.

## 6. Twilio trial (🧑 you)

1. Sign up. The trial includes credit and one phone number. **Verify your own mobile**: trial accounts can only text and call verified numbers.
2. Buy or claim a number with SMS + Voice.
3. Number → Messaging → "A message comes in": **Webhook** `https://<render-app>.onrender.com/webhooks/twilio/sms` (HTTP POST).
4. Messaging Service / number: **turn off Advanced Opt-Out** (we send our own STOP/START/HELP confirmations, ADR-0022).
5. Render env: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER=+1...`.
6. Real run, never on the demo store (demo tenants are always simulated, by design):
   - Register a real merchant on the site.
   - In Settings, turn **off** Simulated mode.
   - Send a generic `abandoned_checkout` webhook (docs/generic-webhook.md) with **your verified phone** and explicit SMS/voice consent.
   - Wait for the steps, or reply STOP from your phone.

## 7. Shopify Partner app + dev store: real OAuth run (🧑 you)

1. partners.shopify.com → **Apps → Create app** → "Create app manually". Copy **Client ID** and **Client secret** → Render `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`. Keep `SHOPIFY_BILLING_TEST=true`.
2. App setup:
   - App URL: `https://<vercel-app>.vercel.app/app`
   - Allowed redirection URL: `https://<vercel-app>.vercel.app/api/v1/integrations/shopify/callback`
3. **Protected customer data:** API access requests → request access to customer **name, email, phone** (needed for checkout contact). Dev stores work while this is in review.
4. Compliance webhooks: edit `apps/api/shopify.app.toml` (client_id, URLs) and run `npx @shopify/cli@latest app deploy` from `apps/api` (free), or paste the 3 compliance URLs in the Partner dashboard.
5. **Stores → Add store → Development store.**
6. **The OAuth run:**
   - On the site, register a real merchant (not the demo).
   - Settings → Connections → type `your-dev-store.myshopify.com` → **Connect Shopify** → approve the scopes (`read_orders, write_orders, read_customers, write_discounts`).
   - You land back on `Settings?shopify=connected`, and the shop shows "connected".
7. **Prove it end to end:**
   - In the dev store, add a product to the cart, start checkout with your email or phone, tick the SMS marketing box, and abandon it.
   - **Carts** shows the checkout within seconds (signed webhook → inbox → worker).
   - Complete the order through our link. The order is credited, and in Shopify admin it carries the **`revenue-os`** tag.
   - **Billing → $50** → Shopify shows a **test** charge → approve → the wallet is credited (verified with Shopify, not the redirect).
8. Uninstall the app in the dev store → `app/uninstalled` arrives → the token is wiped. About 48 h later Shopify sends `shop/redact` (ADR-0018/0023).

## 8. Free-tier smoke (label it honestly)

```bash
docker run --rm -v "$PWD/k6:/k6" -w /k6 -e API_URL=https://<render-app>.onrender.com grafana/k6:0.54.0 run smoke-free-tier.js
```

Report it as **"free tier, not representative"** (cold starts, CPU throttling). Real numbers are in docs/scaling.md.
