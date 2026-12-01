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
  API-->>X: 401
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
