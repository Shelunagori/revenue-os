# ADR-0006: LLM provider interface, switched by env

- Status: Accepted (fixed decision). Implemented in Phase 4.

## Decision

One `LlmProvider` interface (`complete`, `stream`, with structured output via Zod). Implementations: `groq` (default), `cloudflare` (Workers AI), `gemini`. Chosen by `LLM_PROVIDER=groq|cloudflare|gemini`. A `fake` provider exists for tests and simulated mode.

## Why

All three have free tiers with different rate limits. Groq has the lowest latency, which matters for voice. Swapping must not touch call-flow code. Output is always validated with Zod before it drives an action.

## Consequences

Prompts stay provider-agnostic. Per-provider quirks stay inside adapters. Contract tests run against the fake provider.
