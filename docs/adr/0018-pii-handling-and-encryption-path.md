# ADR-0018: PII handling now, column encryption path later

- Status: Accepted (Phase 2, user decision: plain columns + RLS for now)

## What we hold

Customer email, phone (E.164), first name and country, on `customers`, `checkouts` and `orders`, plus raw webhook payloads in `webhook_events`.

## Now

- **Plain columns protected by RLS** (tenant isolation) and Neon's encryption at rest (AES-256, provider-managed).
- **Secrets are different from PII.** Shopify access tokens and generic webhook signing secrets _are_ encrypted at the application level (AES-256-GCM, `ENCRYPTION_KEY`, versioned format `v1:iv:tag:ct`). They are credentials, and leaking them would let an attacker act on a merchant's store.
- **Logs never contain PII.** A pino `formatters.log` hook masks any `email`/`phone`-like field at any depth (`j***@example.com`, `+49*******678`). Stored processing errors are masked the same way. Tested.
- **Privacy webhooks:**
  - `customers/redact` deletes the customer row, nulls email, phone and recovery URL on checkouts and orders (keeping money fields for accounting and the ledger), and scrubs inbox payloads that mention the customer.
  - `shop/redact` deletes all Shopify-sourced data for the tenant and wipes the token.
  - `customers/data_request` records a request with counts of what we hold. The export itself is in pending.md.
  - The privacy request's own payload is replaced by a stub after processing.

## Later: column-level encryption path

When we need it (enterprise merchant, SOC 2, or the data leaves the EU), in this order:

1. **Envelope encryption per tenant.** Each tenant gets a data key (DEK), wrapped by a KMS key (KEK) such as AWS KMS, GCP KMS or Vault Transit. Wrapped DEKs are stored on `tenants`. Crypto-shredding a tenant means deleting its DEK.
2. **Blind index for lookups.** Matching by phone or email (consent ledger, STOP handling, redaction) needs equality search. Store `phone_bidx = HMAC(tenant_index_key, e164)` next to `phone_enc`, with a unique/lookup index on the bidx.
3. **Migration:** add `*_enc` and `*_bidx` columns, backfill in batches with a pg-boss job, switch reads behind a repository function, then drop the plain columns. The `v1:` prefix lets us rotate keys (`v2:` = new KEK) lazily on read.
4. **Logs and payloads:** encrypt the `webhook_events.payload` column the same way, or keep payloads only N days (cheaper).

Cost: KMS calls (cache unwrapped DEKs in memory with a TTL), and no SQL `LIKE` or sorting on encrypted fields. That's acceptable because we only ever do equality lookups on contacts.
