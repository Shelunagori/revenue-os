# ADR-0026: Human closers: claim, reveal, outcomes, bridging behind a flag

- Status: Accepted (Phase 4, user decision: option A, B behind a flag)

- **Queue:** human `call_tasks` (cart ≥ threshold, the customer asked for a person, or an AI handoff), each with a quiet-hours window. The list shows **masked** phones.
- **Claim:** an atomic `pending → in_progress` with a row lock (two closers racing: one wins, the other gets 409; tested). It re-checks journey state, effective voice consent and the customer's 09:00–21:00. The **full phone is revealed only in the claim response**, audited as `call_task.claimed {phone_revealed: true}`.
- **Outcomes** (claimer only): `reached_will_buy | reached_not_interested | no_answer | voicemail | do_not_call | wrong_number`, plus notes.
  - `do_not_call` revokes voice consent (`human_closer` source).
  - `no_answer`/`voicemail` may set `retryAt`, validated to be in the future, inside the journey window and inside the customer's local window; otherwise 400.
  - Everything lands on the journey timeline and the audit log.
- **Bridging (`HUMAN_BRIDGE_ENABLED=false` by default):** Twilio first rings the closer's phone, then `/voice/bridge` TwiML dials the customer with our caller ID. Consent is re-checked at connect time. On the Twilio trial both numbers must be verified. In simulated mode a bridge is recorded as a completed simulated call.
- One AI task and one human task per journey max (`UNIQUE (journey_id, target)`).
