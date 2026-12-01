# Architecture

## System context (target, all phases)

```mermaid
flowchart LR
  subgraph Browser
    UI[Merchant / operator dashboard]
  end
  subgraph Vercel
    WEB[Next.js App Router<br/>rewrites /api/* → API]
  end
  subgraph Render["Render (free web service)"]
    API[Fastify API]
    WRK[pg-boss worker<br/>same process]
  end
  subgraph Neon["Neon Postgres"]
    POOL[(Pooled endpoint<br/>app_user, RLS)]
    DIRECT[(Direct endpoint<br/>migrations + pg-boss)]
  end
  SHOP[Shopify webhooks] -->|HMAC verified| API
  TWI[Twilio SMS / Voice] <-->|signature verified| API
  LLM[LLM provider<br/>groq / cloudflare / gemini] <--> WRK
  UI -->|same-origin| WEB -->|proxy| API
  API --> POOL
  WRK --> DIRECT
  API -. enqueue .-> DIRECT
  UPT[UptimeRobot] -->|GET /health| API
```

## Phase 1: what exists now

```mermaid
flowchart TB
  subgraph web["apps/web"]
    L[layout.tsx<br/>AuthProvider + WakeUpPopup]
    P[/login /register /dashboard/]
    C[lib/api.ts<br/>in-memory access token,<br/>single-flight refresh]
  end
  subgraph api["apps/api"]
    H[GET /health]
    A[/api/v1/auth/*<br/>register login refresh logout me/]
    PL[/api/v1/platform/tenants<br/>platform_admin + reason/]
    S[helmet · CORS · rate-limit · Zod · error handler]
    CTX[withContext → set_config app.tenant_id / app.user_id]
  end
  subgraph db["Postgres"]
    T[(tenants)]
    U[(users)]
    R[(refresh_tokens)]
    AU[(audit_log<br/>append-only)]
    F[[SECURITY DEFINER:<br/>auth_user_by_email<br/>auth_refresh_by_hash<br/>platform_list_tenants]]
  end
  P --> C -->|/api proxy| S --> A & PL & H
  A --> CTX --> T & U & R & AU
  A --> F
  PL --> F --> AU
```

## Phase 2: ingestion

```mermaid
sequenceDiagram
  participant S as Shopify / generic sender
  participant API as Fastify /webhooks/*
  participant DB as Postgres (app_user, RLS)
  participant Q as pg-boss (direct conn)
  participant W as Worker (same process)
  S->>API: POST + HMAC over raw body
  API->>API: verify signature (401 if bad)
  API->>DB: definer lookup: shop domain / key id → tenant
  API->>DB: INSERT webhook_events ON CONFLICT DO NOTHING
  alt new event
    API->>Q: enqueue ingest.process {eventId, tenantId}
    API-->>S: 200 / 202 accepted
  else duplicate
    API-->>S: 200 duplicate
  end
  Q->>W: job
  W->>DB: withContext(tenant): lock event, normalize, versioned upsert
  W->>DB: status processed / ignored (or attempts+1, masked error)
  Note over Q,W: retry with backoff; failed after 5 attempts
  Note over Q: cron sweeper re-enqueues pending > 60 s
```

```mermaid
flowchart LR
  OWNER[Merchant owner] -->|POST install {shop}| API
  API -->|state nonce + Lax cookie| OWNER
  OWNER -->|authorize| SHOP[Shopify admin]
  SHOP -->|redirect code+hmac+state| WEB[Next proxy] --> API
  API -->|exchange code| SHOP
  API -->|encrypted token| DB[(shopify_shops)]
  API -->|webhookSubscriptionCreate| SHOP
```

Normalized model: `customers`, `checkouts` (open / abandoned / payment_declined / completed, terminal), `orders`, `privacy_requests`. Money is integer minor units. Ordering rules are in ADR-0016.

## Phase 3: orchestration + compliance

```mermaid
stateDiagram-v2
  [*] --> scheduled: checkout open/abandoned (journey created in the ingest tx)
  scheduled --> cancelled: order before +30 min
  scheduled --> holdout: start, bucket < holdout%
  scheduled --> active: start
  state active {
    [*] --> sms1: +30 min, SMS consent, 09-21 local
    sms1 --> voice: +2 h
    voice --> sms2: +24 h (call_task → AI or human)
    sms2 --> [*]: single-use code
  }
  active --> recovered: order
  holdout --> recovered: order (tracked, never contacted)
  active --> opted_out: STOP / STOPALL / UNSUBSCRIBE / CANCEL / END / QUIT
  active --> expired: +72 h
  holdout --> expired: +72 h
```

```mermaid
sequenceDiagram
  participant Cron as pg-boss cron (1/min)
  participant Adv as journey.advance
  participant DB as Postgres (app_user, RLS)
  participant Send as message.send
  participant P as SMS provider (simulated | Twilio)
  Cron->>DB: journeys_due(now)
  Cron->>Adv: enqueue per journey (singleton)
  Adv->>DB: lock journey, check consent + quiet hours, INSERT outbound (unique journey+step)
  Adv->>Send: enqueue after commit
  Send->>DB: lock msg, RE-CHECK consent + quiet hours + journey, claim queued→sending
  Send->>P: send (outside tx)
  Send->>DB: sent / delivered / failed + timeline event
  P-->>DB: Twilio status callback (signed), inbound STOP (signed) → ledger
```

## Phase 4: AI voice + human closers

```mermaid
sequenceDiagram
  participant Tick as minute ticker
  participant Dial as call.place
  participant TW as Twilio (or simulator)
  participant Core as voice core (onAnswered / onSpeech / onCallStatus)
  participant LLM as LLM (groq | cloudflare | gemini | fallback)
  participant DB as Postgres (RLS)
  Tick->>Dial: call_tasks_due(now)
  Dial->>DB: lock task; journey active? voice consent? 09-21 local? 30 min gap after SMS?
  Dial->>TW: Calls.json (AMD on)
  TW->>Core: /voice/answer (signed)
  alt machine
    Core-->>TW: <Hangup/> (no voicemail)
  else human
    Core->>DB: transcript turn 1 = fixed AI disclosure
    Core-->>TW: <Gather speech><Say>disclosure</Say></Gather>
    loop each turn
      TW->>Core: /voice/turn SpeechResult
      Core->>Core: rules (card digits, opt-out, human, max turns)
      Core->>LLM: JSON turn (no phone/email)
      Core->>DB: actions via gates: SMS outbox · journey code · human task · revoke voice
      Core-->>TW: <Gather><Say>reply</Say></Gather> or <Say/><Hangup/>
    end
  end
  TW->>Core: /voice/status → call + task finalized
```

Human closers: masked queue → atomic claim (full phone revealed to the claimer, audited) → outcome (`do_not_call` revokes voice; `no_answer` + retry inside the customer's window) → optional Twilio bridge (flag).

## Phase 5: wallet, credits, incrementality

```mermaid
flowchart LR
  SMS[SMS with /r/token] -->|human click, bots flagged| CLK[(link_clicks)]
  ORD[order webhook] -->|completes a contacted journey (never holdout)| CR[(credits: pending)]
  CODE[our code on order] --> CR
  CALL[answered call] -. evidence .-> EVAL
  CLK -. evidence .-> EVAL
  CR --> EVAL{minute ticker: evaluate<br/>within 72h AND click / code / call?}
  EVAL -->|no| NC[not_credited]
  EVAL -->|yes| FX[ECB rate on order date] --> FEE[fee entry: wallet -15% / revenue +]
  FEE --> TAG[Shopify tagsAdd revenue-os]
  TOP[top-up: Shopify bill or simulated] --> W[(merchant_wallet)]
  FEE --> W
  REF[refund within 30d] --> REV[proportional reversal entry] --> W
  W -->|balance <= 0| PAUSE[pause NEW contact]
```

Ledger invariants (balanced entries, append-only, balance only via the posting trigger) live in Postgres (ADR-0027). The incrementality report compares treated vs holdout journeys intent-to-treat, with a Newcombe CI (ADR-0028).

## Phase 6: demo, operator console, seed

```mermaid
flowchart LR
  L[Landing: Try as merchant / Try as operator] -->|POST /auth/demo| A[demo session, JWT dm=true]
  A --> M[Merchant app: Overview, Carts, Calls, Closers, Billing, Settings]
  A --> O[Operator console]
  M -. destructive settings .-> X[denyDemo 403]
  O -->|reason| P1[(platform_merchants_overview: audited)]
  O -->|reason| P2[(platform_merchant_detail: aggregates only, audited)]
  O -->|reason| R[(demo_purge_tenant, demo tenants only, audited)] --> S[seed generator: same pure rules] --> V[verifySeed invariants]
```

## Refresh rotation and reuse detection

```mermaid
sequenceDiagram
  participant B as Browser (legit)
  participant X as Attacker (stole RT1)
  participant API
  participant DB
  B->>API: POST /auth/refresh (RT1)
  API->>DB: UPDATE ... SET used_at WHERE id=RT1 AND used_at IS NULL
  DB-->>API: 1 row
  API->>DB: INSERT RT2 (same family, parent RT1)
  API-->>B: access token + cookie RT2
  X->>API: POST /auth/refresh (RT1 again)
  API->>DB: UPDATE ... WHERE used_at IS NULL
  DB-->>API: 0 rows → reuse
  API->>DB: revoke whole family + audit auth.refresh_reuse_detected
  API-->>X: 401 (if > 10 s after rotation; within 10 s the same child is returned, ADR-0007)
  B->>API: POST /auth/refresh (RT2)
  API-->>B: 401 (family revoked) → log in again
```

## Tenant isolation layers

1. **JWT** carries `tid`; the route reads only from the token, never from input.
2. **withContext** sets `app.tenant_id` / `app.user_id` per transaction (`set_config(..., true)`, PgBouncer-safe).
3. **RLS** on every tenant table; with no context, queries return 0 rows.
4. **app_user** is non-owner and non-BYPASSRLS (asserted in tests).
5. **Cross-tenant** only through `platform_*` definer functions: DB re-checks the role, requires a reason, audits.

## Connections

| Use                         | Role                          | Neon endpoint                              |
| --------------------------- | ----------------------------- | ------------------------------------------ |
| API requests                | `app_user`                    | pooled (`-pooler`)                         |
| Migrations, bootstrap, seed | owner                         | direct                                     |
| pg-boss worker (Phase 2+)   | owner or dedicated queue role | **direct** (LISTEN/NOTIFY, advisory locks) |
