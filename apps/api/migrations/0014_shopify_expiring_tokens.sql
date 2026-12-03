-- Up Migration

-- Expiring offline access tokens (required for Shopify apps created on/after 2026-12-01):
-- 1 h access token + rotating 90-day refresh token. Both encrypted (lib/crypto.ts).
-- NULL expiry = legacy non-expiring token. needs_reauth = refresh refused (401): the
-- merchant must press Reconnect. Existing RLS policy and grants on shopify_shops apply.
ALTER TABLE shopify_shops
  ADD COLUMN refresh_token_enc        text,
  ADD COLUMN access_token_expires_at  timestamptz,
  ADD COLUMN refresh_token_expires_at timestamptz,
  ADD COLUMN needs_reauth             boolean NOT NULL DEFAULT false;

-- Worker: shops still holding a legacy token (cross-tenant listing only; the exchange
-- itself runs per tenant through withContext).
CREATE FUNCTION shops_with_legacy_tokens(p_limit int)
  RETURNS TABLE (tenant_id uuid, shop_domain citext)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT s.tenant_id, s.shop_domain FROM shopify_shops s
    WHERE s.uninstalled_at IS NULL AND s.access_token_enc IS NOT NULL
      AND s.access_token_expires_at IS NULL AND NOT s.needs_reauth
    ORDER BY s.updated_at LIMIT p_limit
  $$;
REVOKE ALL ON FUNCTION shops_with_legacy_tokens(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shops_with_legacy_tokens(int) TO app_user;

-- Down Migration

DROP FUNCTION IF EXISTS shops_with_legacy_tokens(int);
ALTER TABLE shopify_shops
  DROP COLUMN IF EXISTS needs_reauth,
  DROP COLUMN IF EXISTS refresh_token_expires_at,
  DROP COLUMN IF EXISTS access_token_expires_at,
  DROP COLUMN IF EXISTS refresh_token_enc;
