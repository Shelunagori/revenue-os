# ADR-0020: Consent ledger (explicit, per channel, provable)

- Status: Accepted (Phase 3, user decisions 1 + 5)

## Decision

- **No contact without explicit consent, separately for SMS and voice.** Absence of a record = no consent.
- `consent_events` is an **append-only ledger** (an UPDATE trigger plus no UPDATE/DELETE grant for `app_user`): `(tenant, phone E.164, channel, granted|revoked, source, evidence, occurred_at)`.
- **Current state = the latest event by `occurred_at`**, the customer's own timeline, not when we received it. A replayed webhook with an old "subscribed" can never undo a newer STOP (tested).
- A source must give us a timestamp, or nothing is recorded ("provable consent").
- Sources:
  - Shopify `customer.sms_marketing_consent` (`consent_updated_at`), and checkout `buyer_accepts_sms` + `sms_marketing_phone`, for SMS.
  - **Voice: merchant attestation (mirrors iSellForYou, user decision).** The store owner confirms **once** in the app (`POST /api/v1/settings/voice-attestation`, owner only, versioned statement, audited, timestamped, insert-only) that their checkout and signup forms collect consent to be called, including by an AI voice. While that attestation is active, a Shopify SMS marketing consent **collected at or after the attestation** also enables voice for that customer. Without it, no calls. The rule is applied when consent is checked, not copied into the ledger, so **withdrawing the attestation stops calls immediately**, and a STOP (an explicit voice revocation) still wins. A Checkout UI extension for separate voice consent is in pending.md.
  - Generic webhook `customer.consent.{sms,voice}` with a required `collected_at`.
  - Inbound keywords: STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT revoke **both** channels. START re-grants **SMS only**.
  - Manual (owner/admin, with a note, audited).
- Consent is checked twice: when a step is planned, and again **at send time** (in the outbox worker), so a STOP between the two always wins.

## Consequences

- Shopify-only merchants get calls only after attesting. SMS consent collected before the attestation date does not imply voice, because those forms may not have mentioned calls (P3-19).
- Effective consent = explicit ledger + attestation rule − suppression list (ADR-0023).
- The ledger keeps phone numbers. See pending.md on keeping opt-outs as a suppression list after GDPR redaction.
