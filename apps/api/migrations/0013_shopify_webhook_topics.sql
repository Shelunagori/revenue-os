-- Up Migration

-- Per-topic webhook registration status (Shopify can refuse one topic, e.g. a 403 on
-- CHECKOUTS_CREATE without protected customer data access, while the others succeed).
-- { "TOPIC": { "ok": bool, "error": text|null, "at": iso } }. Error text is Shopify's
-- own, bounded and token-redacted by the client. Existing RLS policy and grants apply.
ALTER TABLE shopify_shops ADD COLUMN webhook_topics jsonb NOT NULL DEFAULT '{}'::jsonb;

-- Down Migration

ALTER TABLE shopify_shops DROP COLUMN IF EXISTS webhook_topics;
