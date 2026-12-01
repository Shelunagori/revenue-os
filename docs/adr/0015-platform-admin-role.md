# ADR-0015: platform_admin role for the iSellForYou operator view

- Status: Accepted (Q4)

## Decision

A fourth role, `platform_admin`, with `tenant_id = NULL` (enforced by a CHECK constraint). It has no implicit cross-tenant visibility: RLS gives it only its own user row. Cross-tenant access exists only through explicit, audited `platform_*` database functions, which re-check the role in the DB, require a reason, and audit in the same transaction. They are exposed under `/api/v1/platform/*` behind a role guard. Creation is CLI-only.

Phase 1 ships one such path: `GET /api/v1/platform/tenants?reason=...`.

See ADR-0008 for the RLS mechanics.
