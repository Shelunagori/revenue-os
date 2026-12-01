# ADR-0023: GDPR redaction vs opt-out suppression

- Status: Accepted (Phase 3 review, user decision)

## Problem

A redaction request (`customers/redact`, `shop/redact`) requires erasing the person. But if we erase their **opt-out** too, a later import of the same phone (an old consent replayed by the store) could make us text someone who told us to stop. That is a TCPA/ePrivacy violation and the worst possible outcome.

## Decision

On redaction, **delete PII everywhere** and keep **only a keyed hash of the phone, and only if the person had opted out**.

- Deleted: `consent_events` (the ledger), `outbound_messages` (including SMS bodies), `inbound_messages`, `call_tasks`, the customer row.
- Nulled: email, phone and recovery URL on checkouts and orders (amounts kept for accounting, ADR-0018).
- Scrubbed: inbox payloads mentioning the customer.
- Kept: `suppression_list(tenant_id, phone_hash, reason='opted_out', suppressed_at)`, where `phone_hash = HMAC-SHA256(PII_PEPPER, E.164)`. That is a SHA-256 hash keyed with a server-side pepper (HMAC is the standard keyed construction). Without the pepper the hash can't be brute-forced from the small phone-number space. The pepper lives only in env (`PII_PEPPER`), never in the DB.
- If the person never opted out, **nothing** is kept.
- The deletes run in `redact_phone(tenant, phone, hash)`, a `SECURITY DEFINER` function that refuses any tenant other than `app_current_tenant()`. `app_user` therefore still has **no DELETE** on the append-only ledger (tested).

## Effect on contact decisions

`effectiveConsent()` treats a suppression entry as a revocation dated `suppressed_at`. Any grant not newer than that is blocked. A **genuinely new** opt-in collected after the suppression is honored. Tested both ways.

## Legal basis (for the record)

Keeping the minimal hash is the standard "suppression list" exception: GDPR Art. 17(3)(b)/(e) and Art. 21, the legitimate interest of honoring an objection. Recital 26 supports it because the keyed hash is not reasonably re-identifiable without the separately held pepper.

## Consequences

- Rotating `PII_PEPPER` breaks existing matches. Rotation would need dual-hash lookups (pending.md).
- Suppression is per tenant (like the ledger). A platform-wide do-not-contact list is a possible later addition.
