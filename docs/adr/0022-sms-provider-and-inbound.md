# ADR-0022: SMS providers, simulated mode, inbound routing

- Status: Accepted (Phase 3)

- `SmsProvider` port with `simulated` and `twilio` implementations. A tenant is simulated if `tenant_settings.simulated_mode` (default **true**), or `SIMULATED_MODE_FORCE=true`, or Twilio isn't configured. The provider is decided when the message is queued and stored on the row, so the UI shows what really happened.
- Simulated mode runs the **same** engine, gates, ledger and outbox. The dashboard shows it live (SSE timeline) and adds two demo controls: _simulate customer reply_ and _fast-forward next step_. Fast-forward still respects quiet hours and consent, and both controls return 409 when the tenant isn't in simulated mode.
- **Twilio webhooks** (`/webhooks/twilio/sms`, `/webhooks/twilio/status`) are verified with `X-Twilio-Signature` (HMAC-SHA1 over the public URL plus sorted params) and return 403 otherwise.
  - Status callbacks only move forward (`sent → delivered/failed`).
  - Inbound replies use TwiML, XML-escaped.
- **Shared sender number (Twilio trial has one):** an inbound SMS is routed to every tenant that texted that phone in the last 30 days (a narrow definer function). An opt-out therefore applies to all of them. Over-applying STOP is the compliant side. Dedicated numbers per tenant are in pending.md.
- Inbound messages are idempotent on `(tenant, provider, provider_message_id)`.
- Twilio's own Advanced Opt-Out should be **disabled** on the messaging service, or customers get two confirmations. We own the replies so they carry the store name.
