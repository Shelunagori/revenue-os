-- Up Migration

-- ---------------------------------------------------------------------------
-- Integrations
-- ---------------------------------------------------------------------------

-- One row per installed Shopify shop. Webhooks are signed with the APP's client
-- secret (env), so there is no per-shop secret; the shop domain resolves the tenant.
CREATE TABLE shopify_shops (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  shop_domain       citext NOT NULL UNIQUE CHECK (shop_domain ~ '^[a-z0-9][a-z0-9-]*\.myshopify\.com$'),
  access_token_enc  text,              -- AES-256-GCM, NULL after uninstall
  scopes            text NOT NULL DEFAULT '',
  webhooks_registered boolean NOT NULL DEFAULT false,
  installed_at      timestamptz NOT NULL DEFAULT now(),
  uninstalled_at    timestamptz,
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX shopify_shops_tenant_idx ON shopify_shops (tenant_id);

-- One-time OAuth state nonces, bound to the tenant + user that started the install.
CREATE TABLE shopify_oauth_states (
  nonce        text PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  shop_domain  citext NOT NULL,
  expires_at   timestamptz NOT NULL,
  used_at      timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX shopify_oauth_states_tenant_idx ON shopify_oauth_states (tenant_id);

-- Per-tenant signing keys for the generic webhook. The secret must be usable to
-- recompute HMACs, so it is encrypted (not hashed).
CREATE TABLE webhook_keys (
  id           text PRIMARY KEY CHECK (id ~ '^whk_[A-Za-z0-9]{16,}$'),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  label        text NOT NULL DEFAULT '',
  secret_enc   text NOT NULL,
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  revoked_at   timestamptz
);
CREATE INDEX webhook_keys_tenant_idx ON webhook_keys (tenant_id);

-- ---------------------------------------------------------------------------
-- Inbox: every accepted webhook lands here first (idempotency + replay + audit).
-- ---------------------------------------------------------------------------
CREATE TABLE webhook_events (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source        text NOT NULL CHECK (source IN ('shopify', 'generic')),
  topic         text NOT NULL,
  external_id   text NOT NULL,          -- X-Shopify-Webhook-Id / generic event id
  occurred_at   timestamptz,            -- X-Shopify-Triggered-At / occurred_at
  payload       jsonb NOT NULL,
  status        text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'processed', 'ignored', 'failed')),
  attempts      int NOT NULL DEFAULT 0,
  last_error    text,
  received_at   timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz,
  CONSTRAINT webhook_events_idempotency UNIQUE (tenant_id, source, external_id)
);
CREATE INDEX webhook_events_status_idx ON webhook_events (status, received_at);
CREATE INDEX webhook_events_tenant_received_idx ON webhook_events (tenant_id, received_at DESC);

-- ---------------------------------------------------------------------------
-- Normalized commerce model. Money in integer minor units.
-- source_updated_at is the version used to reject out-of-order (older) updates.
-- ---------------------------------------------------------------------------
CREATE TABLE customers (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source        text NOT NULL CHECK (source IN ('shopify', 'generic')),
  external_id   text NOT NULL,
  email         citext,
  phone_e164    text,
  first_name    text,
  country_code  text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customers_source_uniq UNIQUE (tenant_id, source, external_id)
);
CREATE INDEX customers_phone_idx ON customers (tenant_id, phone_e164);

CREATE TABLE checkouts (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source             text NOT NULL CHECK (source IN ('shopify', 'generic')),
  external_id        text NOT NULL,
  customer_id        uuid REFERENCES customers(id) ON DELETE SET NULL,
  status             text NOT NULL
                     CHECK (status IN ('open', 'abandoned', 'payment_declined', 'completed')),
  email              citext,
  phone_e164         text,
  country_code       text,
  currency           char(3),
  total_minor        bigint CHECK (total_minor IS NULL OR total_minor >= 0),
  line_items         jsonb NOT NULL DEFAULT '[]'::jsonb,
  recovery_url       text,
  decline_reason     text,
  source_created_at  timestamptz,
  source_updated_at  timestamptz,       -- NULL = placeholder created from an order
  completed_at       timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT checkouts_source_uniq UNIQUE (tenant_id, source, external_id)
);
CREATE INDEX checkouts_tenant_status_idx ON checkouts (tenant_id, status, source_updated_at DESC);

CREATE TABLE orders (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source                text NOT NULL CHECK (source IN ('shopify', 'generic')),
  external_id           text NOT NULL,
  checkout_external_id  text,
  customer_id           uuid REFERENCES customers(id) ON DELETE SET NULL,
  email                 citext,
  phone_e164            text,
  currency              char(3) NOT NULL,
  total_minor           bigint NOT NULL CHECK (total_minor >= 0),
  financial_status      text,
  source_created_at     timestamptz,
  source_updated_at     timestamptz NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT orders_source_uniq UNIQUE (tenant_id, source, external_id)
);
CREATE INDEX orders_tenant_created_idx ON orders (tenant_id, source_created_at DESC);
CREATE INDEX orders_checkout_idx ON orders (tenant_id, source, checkout_external_id);

-- GDPR / Shopify mandatory privacy requests we must act on.
CREATE TABLE privacy_requests (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind           text NOT NULL CHECK (kind IN ('customer_data_request', 'customer_redact', 'shop_redact')),
  source         text NOT NULL DEFAULT 'shopify',
  subject        jsonb NOT NULL DEFAULT '{}'::jsonb,   -- external ids only, no raw PII
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed')),
  result         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  completed_at   timestamptz
);
CREATE INDEX privacy_requests_tenant_idx ON privacy_requests (tenant_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- RLS: every table above is tenant-scoped.
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['shopify_shops', 'shopify_oauth_states', 'webhook_keys', 'webhook_events',
                           'customers', 'checkouts', 'orders', 'privacy_requests']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())',
                   t || '_isolation', t);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE ON shopify_shops, shopify_oauth_states, webhook_keys, webhook_events,
  customers, checkouts, orders, privacy_requests TO app_user;
-- DELETE only where redaction requires it.
GRANT DELETE ON customers, checkouts, orders, webhook_events TO app_user;

-- ---------------------------------------------------------------------------
-- Pre-tenant lookups (SECURITY DEFINER, pinned search_path).
-- ---------------------------------------------------------------------------

-- Webhook: shop domain -> tenant. Includes uninstalled shops (shop/redact arrives ~48h later).
CREATE FUNCTION shopify_shop_tenant(p_shop citext)
  RETURNS TABLE (tenant_id uuid, uninstalled_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT s.tenant_id, s.uninstalled_at FROM shopify_shops s WHERE s.shop_domain = p_shop $$;

-- OAuth callback: atomically consume a nonce (single use, unexpired).
CREATE FUNCTION shopify_consume_oauth_state(p_nonce text)
  RETURNS TABLE (tenant_id uuid, user_id uuid, shop_domain citext)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    UPDATE shopify_oauth_states s SET used_at = now()
    WHERE s.nonce = p_nonce AND s.used_at IS NULL AND s.expires_at > now()
    RETURNING s.tenant_id, s.user_id, s.shop_domain
  $$;

-- Generic webhook: key id -> tenant + encrypted secret (active keys only).
CREATE FUNCTION webhook_key_lookup(p_key_id text)
  RETURNS TABLE (tenant_id uuid, secret_enc text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT k.tenant_id, k.secret_enc FROM webhook_keys k WHERE k.id = p_key_id AND k.revoked_at IS NULL $$;

-- Sweeper: ids of inbox rows stuck in pending (enqueue lost after commit).
-- Returns only ids + tenant ids; processing happens under RLS.
CREATE FUNCTION webhook_events_stuck(p_older_than_sec int, p_limit int)
  RETURNS TABLE (id uuid, tenant_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT e.id, e.tenant_id FROM webhook_events e
    WHERE e.status = 'pending' AND e.received_at < now() - make_interval(secs => p_older_than_sec)
    ORDER BY e.received_at LIMIT p_limit
  $$;

REVOKE ALL ON FUNCTION shopify_shop_tenant(citext), shopify_consume_oauth_state(text),
  webhook_key_lookup(text), webhook_events_stuck(int, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shopify_shop_tenant(citext), shopify_consume_oauth_state(text),
  webhook_key_lookup(text), webhook_events_stuck(int, int) TO app_user;

-- Down Migration

DROP FUNCTION IF EXISTS webhook_events_stuck(int, int);
DROP FUNCTION IF EXISTS webhook_key_lookup(text);
DROP FUNCTION IF EXISTS shopify_consume_oauth_state(text);
DROP FUNCTION IF EXISTS shopify_shop_tenant(citext);
DROP TABLE IF EXISTS privacy_requests, orders, checkouts, customers, webhook_events,
  webhook_keys, shopify_oauth_states, shopify_shops;
