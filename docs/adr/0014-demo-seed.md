# ADR-0014: Demo login and seed data

- Status: Accepted

- Phase 1: one idempotent seed creates "Demo Store" with owner `demo@revenue-os.dev` (password from `DEMO_PASSWORD`). The login page shows the demo credentials.
- Phase 6: a large realistic seed (many merchants, thousands of checkouts, orders, conversations, wallet entries), deterministic (fixed random seed) so screenshots and numbers stay stable.
- Seeds run as the owner role and never in tests.
