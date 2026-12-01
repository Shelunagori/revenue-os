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
