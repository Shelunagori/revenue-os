# ADR-0001: Monorepo with Turborepo + pnpm

- Status: Accepted (fixed decision)
- Date: 2026-12-01

## Context

Web, API and shared schemas change together (an API contract change touches the Zod schema, the server and the client). One person, zero budget, and CI minutes count.

## Decision

One repo. pnpm workspaces (`apps/*`, `packages/*`) and Turborepo for task graph and caching.

- `apps/web`: Next.js App Router
- `apps/api`: Fastify
- `packages/shared`: Zod schemas, the single source of truth for API contracts
- `packages/config`: tsconfig and eslint presets

## Consequences

- Atomic changes across contract, server and client; one CI pipeline.
- `turbo run test` only rebuilds what changed.
- Deploys stay independent (Vercel builds `apps/web`, Render builds `apps/api`).
- Cost: workspace tooling adds a little setup (e.g. `transpilePackages`, build order via `^build`).
