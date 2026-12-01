# ADR-0003: Next.js App Router with a same-origin /api proxy

- Status: Accepted (fixed decision)

## Context

Web is on Vercel (`*.vercel.app`), API on Render (`*.onrender.com`). Those are different _sites_, so a refresh cookie set by the API is third-party from the browser's view. Safari ITP and Chrome's third-party cookie restrictions block or partition it, and we would have to weaken it to `SameSite=None`.

## Decision

Next.js `rewrites()` proxy `/api/*` to the Render API (and `/api/health` to `/health`). The browser only ever talks to the web origin, so the refresh cookie is first-party with `SameSite=Strict` and `Path=/api/v1/auth`.

## Consequences

- No CORS needed for the browser path (the allowlist still exists for direct calls and as defense in depth).
- `SameSite=Strict` + a JSON-only API is our CSRF protection.
- Every request takes one extra hop through Vercel's edge. Acceptable for a dashboard.
- The API sees Vercel's IP unless we trust `X-Forwarded-For` (`TRUST_PROXY=true` on Render). See pending.md on proxy hop trust.
