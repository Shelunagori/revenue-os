# ADR-0031: One-click demo accounts and the operator console

- Status: Accepted (Phase 6, user decisions)

## Demo accounts

- The landing page offers **Try as merchant** and **Try as operator**. `POST /api/v1/auth/demo {as}` logs into the seeded demo owner or the demo platform_admin **without a password**. It reaches only users flagged `is_demo` (narrow definer lookup), is rate-limited, audited (`auth.demo_login`), and can be turned off with `DEMO_LOGIN_ENABLED=false` (route returns 404).
- The JWT carries `dm: true`. **Read-mostly:** `denyDemo` blocks the destructive or irreversible actions with 403 "disabled in the demo account": journey settings, billing fee, voice attestation, Shopify install, and webhook key revocation. Exploring, simulating replies and calls, claiming closer tasks, simulated top-ups and replaying failed events stay allowed. They're what a reviewer wants to try, and Reset demo undoes them.

## Operator console (platform_admin)

- **Aggregates** across merchants (`platform_merchants_overview`) and a **read-only drill-down** (`platform_merchant_detail`). Both are SECURITY DEFINER functions that re-check the role in the database, **require a reason**, and write an audit row in the same transaction. The drill-down returns counts and money only, **no customer PII** (tested).
- **Reset demo store:** `demo_purge_tenant` (platform_admin + reason + audited, **demo tenants only**) wipes the demo store's data and keeps the tenant and its users, so demo logins stay valid. The generator then re-seeds it. The ledger stays immutable for every real tenant: the immutability trigger allows a DELETE only inside that function and only for an `is_demo` tenant.
