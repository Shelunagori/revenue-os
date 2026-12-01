# ADR-0012: Simulated mode for SMS/voice providers

- Status: Accepted (fixed decision). Implemented in Phase 3/4.

## Context

Twilio trial only reaches verified numbers, so a reviewer cannot receive a real call or SMS.

## Decision

Messaging and voice go through provider interfaces (`SmsProvider`, `VoiceProvider`). A `simulated` implementation runs the **same** orchestration, compliance checks (consent, STOP, quiet hours), queue jobs and ledger postings. It emits events that the UI streams live (e.g. "SMS sent → customer replied → AI call → handed to human"). The toggle is per tenant, plus a global env override. Real mode uses Twilio with signature-verified webhooks.

## Consequences

Demo-able end to end at zero cost. Tests use the simulated providers. The only untested-in-demo surface is the Twilio adapter itself, which gets contract tests.
