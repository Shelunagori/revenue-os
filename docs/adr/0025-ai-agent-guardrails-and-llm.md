# ADR-0025: AI voice agent: guardrails, LLM usage, data minimization

- Status: Accepted (Phase 4)

## Shape of a turn

`decideTurn()` returns `{reply, action, outcome}` with `action ∈ continue | send_link | send_discount | handoff_human | opt_out | end`. Order:

1. **Deterministic rules first (model never called):**
   - card-number-like digits → masked, the customer is told not to share them, and a secure link is sent by SMS (PCI: no card data on calls, in transcripts, or sent to the model);
   - opt-out phrases ("stop calling", "don't call", "remove me") → revoke **voice** consent (`voice_request`);
   - a request for a person → human callback task;
   - turn limit (`VOICE_MAX_TURNS`, default 8) → polite close.
2. **Model** (`LLM_PROVIDER` groq | cloudflare | gemini) in JSON mode. Output is **Zod-validated** and **post-filtered**: URLs removed, any discount other than the tenant's configured % rejected, length capped. One retry, then step 3.
3. **Fallback:** "I'll text you a secure link" (if SMS consent) or a polite goodbye. The same path covers model timeouts and errors.

## Hard guarantees (tested)

- The disclosure is **fixed text** and always the first agent turn.
- The model can only _request_ actions. Effects run through the normal gates: SMS goes via the consent-checked outbox, the discount is the journey's single-use code (same code SMS 2 reuses), and the handoff creates a quiet-hours-bounded human task.
- Without SMS consent the model cannot cause a text: link/discount actions become a polite end.
- Silence twice → the call ends.

## Data sent to the LLM

Store name, cart item titles and quantities, cart total, configured discount %, and the conversation (customer card digits already masked). **Never** the phone number, email or address. Provider notes for production: Groq API data is not used for training; **Gemini's free tier may use prompts to improve Google products**, so use a paid tier or DPA before real EU traffic (pending.md).

## No API key

`createLlmProvider` falls back to a small deterministic agent (`FakeLlm` heuristics), so the simulated demo works with zero credentials.

## Transcripts

`call_turns`, tenant RLS, insert-only for `app_user`, `expires_at = +30 days`, purged daily by `purge_expired_call_turns` (user decision 2). Erased with the phone on GDPR redaction (calls cascade).
