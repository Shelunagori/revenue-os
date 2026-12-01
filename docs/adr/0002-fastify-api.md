# ADR-0002: Fastify for the API

- Status: Accepted (fixed decision)

## Context

We need a Node HTTP server that handles webhook bursts (Shopify, Twilio) cheaply on a 512 MB Render free instance.

## Decision

Fastify 5 + TypeScript. Plugins: `@fastify/helmet`, `@fastify/cors`, `@fastify/rate-limit`, `@fastify/cookie`. Built-in pino logging with secret redaction. Request handlers are tested with `app.inject` (no network), against a real Postgres.

## Alternatives

- Express: slower, weaker plugin encapsulation and typing.
- NestJS: heavy DI framework and boilerplate for a small team; slower cold starts on free tier.
- Next.js route handlers only: couples API to Vercel limits (function timeouts, no long-lived worker for pg-boss).

## Consequences

The worker (pg-boss, ADR-0005) runs in the same long-lived process.
