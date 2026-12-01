# ADR-0009: Kysely for queries, node-pg-migrate with plain SQL migrations

- Status: Accepted (D1)

## Context

The data layer is RLS-heavy: roles, policies, `SECURITY DEFINER` functions, triggers, and later a double-entry ledger with constraints and `SERIALIZABLE` / `SELECT ... FOR UPDATE`. We need full control over SQL and over which connection, role and transaction a query uses.

## Decision

- **Migrations:** `node-pg-migrate` running plain `.sql` files (`-- Up Migration` / `-- Down Migration`), each in a single transaction, applied as the owner over the direct connection.
- **Queries:** Kysely (a type-safe SQL builder, no runtime model layer) on `pg`. Raw `sql` templates are used where clearer (calling definer functions).

## Alternatives

- **Prisma:** its own connection and engine make per-transaction `set_config` awkward, RLS/policies/functions are outside its schema language, and its engine is heavy for a 512 MB free instance.
- **Drizzle:** good, but RLS and function support in its migration generator is partial. We would hand-write SQL anyway.
- **TypeORM / Sequelize:** too much magic for a ledger.

## Consequences

DB types are hand-written in `src/db/types.ts` (could be generated later with `kysely-codegen`; see pending.md). Reviewers read the exact SQL that runs.
