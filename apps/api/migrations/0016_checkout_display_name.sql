-- Up Migration

-- The checkout number people see (Shopify `name`, e.g. "#1001"). The internal key stays
-- external_id (Shopify checkout `token` since API 2026-04). Existing RLS applies.
ALTER TABLE checkouts ADD COLUMN display_name text CHECK (char_length(display_name) <= 64);

-- Down Migration

ALTER TABLE checkouts DROP COLUMN IF EXISTS display_name;
