# ADR-0010: Security baseline

- Status: Accepted (fixed decision)

- **Input:** every body and query is parsed with a Zod schema from `packages/shared` (`.strict()`, so unknown keys are rejected). Body limit 64 KB. Malformed JSON returns 400.
- **Errors:** uniform `{ error: { code, message, requestId } }`. 5xx errors never leak internals. Every response carries `x-request-id`.
- **Rate limiting:** global 300/min per IP; auth routes 10/min per IP (env-tunable). `/health` is exempt. In-memory store (single instance); see pending.md for multi-instance.
- **Headers:** helmet (HSTS, nosniff, frame-deny, CSP defaults) on the API, and baseline headers on web.
- **CORS:** explicit allowlist (`CORS_ORIGINS`) with credentials.
- **Secrets:** only in env, validated at boot (`env.ts` fails fast). `.env*` is gitignored and only `.env.example` is committed. Logs redact `authorization`, `cookie`, `set-cookie`.
- **Tenant isolation:** RLS (ADR-0008). **Audit log:** append-only.
- **Webhooks (Phase 2+):** Shopify HMAC-SHA256 over the raw body and Twilio `X-Twilio-Signature`, both verified with constant-time compare before parsing, plus idempotency keys.
- **Dependencies:** pnpm `allowBuilds` allowlist for install scripts.
