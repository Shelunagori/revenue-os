# ADR-0004: Zero-budget hosting on free tiers

- Status: Accepted (fixed decision)

| Concern      | Service                     | Free-tier limit that shapes the design                                |
| ------------ | --------------------------- | --------------------------------------------------------------------- |
| Web          | Vercel Hobby                | serverless only; fine for the UI                                      |
| API + worker | Render free web service     | sleeps after ~15 min idle; ~30-60 s cold start; no background workers |
| Database     | Neon Postgres free          | 0.5 GB storage, autosuspend; pooled + direct endpoints                |
| SMS + voice  | Twilio trial                | only verified numbers (so: simulated mode, ADR-0012)                  |
| Commerce     | Shopify Partner + dev store | free                                                                  |

## Consequences

- No Redis: the queue is on Postgres (ADR-0005).
- Cold starts are handled in the UX (ADR-0011).
- Everything is env-configured, so moving to paid tiers changes config, not code.
