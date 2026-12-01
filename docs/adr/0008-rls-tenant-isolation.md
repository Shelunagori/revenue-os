# ADR-0008: Tenant isolation with Postgres Row-Level Security

- Status: Accepted (fixed decision)

## Decision

- The API connects as `app_user`: a LOGIN role that is **not** superuser, **not** BYPASSRLS and **not** the table owner. Migrations run as the owner.
- Every request runs in a transaction that sets `app.tenant_id` and `app.user_id` via `set_config(..., true)` (transaction-local, so safe with PgBouncer transaction pooling). Helper: `withContext()`.
- Policies:
  - `tenants`: `id = app_current_tenant()`
  - `users`: own tenant, or own row (a platform_admin has no tenant)
  - `refresh_tokens`: `user_id = app_current_user()`
  - `audit_log`: SELECT own tenant only; INSERT with `tenant_id` NULL or own tenant. No UPDATE or DELETE grant, and a trigger makes it append-only even for the owner.
- With no context set, queries return zero rows (fail closed).
- Before a tenant is known (login by email, refresh by hash) we use two narrow `SECURITY DEFINER` functions that return only what auth needs.
- `FORCE ROW LEVEL SECURITY` is deliberately **not** set. The definer functions rely on the owner bypassing RLS. The app never connects as the owner, which a test asserts.

## Platform admin (iSellForYou operator)

`platform_admin` users have `tenant_id = NULL`. On normal tables they see **nothing** cross-tenant (tested). Cross-tenant reads go only through explicit `platform_*` SECURITY DEFINER functions, which:

1. re-check in the database that the actor really is a `platform_admin` (a forged or buggy JWT role is not enough; tested),
2. require a written reason,
3. write the audit row in the same transaction.
   The API route additionally requires the `platform_admin` JWT role. Platform admins are created only by a CLI using owner credentials. No API exists for it.

## Consequences

- A forgotten `WHERE tenant_id = ?` cannot leak data.
- Every new tenant table needs `tenant_id`, RLS enabled, a policy and an RLS test. This is a CLAUDE.md rule.
