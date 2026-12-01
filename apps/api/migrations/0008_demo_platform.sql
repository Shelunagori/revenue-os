-- Up Migration

-- Demo accounts: one-click login, read-mostly (destructive settings blocked).
ALTER TABLE tenants ADD COLUMN is_demo boolean NOT NULL DEFAULT false;
-- Seed parameters, so "Reset demo" regenerates exactly the same store.
ALTER TABLE tenants ADD COLUMN seed_meta jsonb;
ALTER TABLE users ADD COLUMN is_demo boolean NOT NULL DEFAULT false;

-- FX provenance (seeded history vs live ECB).
ALTER TABLE fx_rates ADD COLUMN source text NOT NULL DEFAULT 'ECB' CHECK (source IN ('ECB', 'seed'));

-- Credited order value in the billing currency (for dashboards; fee basis).
ALTER TABLE credits ADD COLUMN order_amount_billing_minor bigint;

-- Login for demo users by role (pre-tenant lookup, demo users only).
CREATE FUNCTION auth_demo_user(p_kind text)
  RETURNS TABLE (id uuid, tenant_id uuid, email citext, role text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT u.id, u.tenant_id, u.email, u.role FROM users u
    WHERE u.is_demo AND ((p_kind = 'operator' AND u.role = 'platform_admin') OR (p_kind = 'merchant' AND u.role = 'owner'))
    ORDER BY u.created_at LIMIT 1
  $$;

-- ---------------------------------------------------------------------------
-- Ledger immutability, with ONE exception: purging a demo tenant (reset demo).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ledger_immutable() RETURNS trigger
  LANGUAGE plpgsql AS $$
  BEGIN
    IF TG_OP = 'DELETE'
       AND current_setting('app.demo_purge_tenant', true) = OLD.tenant_id::text
       AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = OLD.tenant_id AND t.is_demo) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'ledger is append-only';
  END $$;

CREATE OR REPLACE FUNCTION consent_events_immutable() RETURNS trigger
  LANGUAGE plpgsql AS $$
  BEGIN
    IF TG_OP = 'DELETE'
       AND current_setting('app.demo_purge_tenant', true) = OLD.tenant_id::text
       AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = OLD.tenant_id AND t.is_demo) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
  END $$;
-- consent tables previously blocked only UPDATE; DELETE is governed by grants + this purge rule.
DROP TRIGGER IF EXISTS consent_events_no_update ON consent_events;
CREATE TRIGGER consent_events_no_update BEFORE UPDATE ON consent_events
  FOR EACH ROW EXECUTE FUNCTION consent_events_immutable();

/**
 * Wipes all business data of a DEMO tenant (keeps the tenant + its users so
 * demo logins stay stable). Platform-admin only, reason required, audited.
 * The generator then re-seeds through the app role.
 */
CREATE FUNCTION demo_purge_tenant(p_actor uuid, p_reason text, p_tenant uuid)
  RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = p_actor AND u.role = 'platform_admin') THEN
      RAISE EXCEPTION 'platform access denied' USING ERRCODE = '42501';
    END IF;
    IF p_reason IS NULL OR length(trim(p_reason)) < 5 THEN
      RAISE EXCEPTION 'platform access requires a reason' USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM tenants t WHERE t.id = p_tenant AND t.is_demo) THEN
      RAISE EXCEPTION 'only demo tenants can be reset' USING ERRCODE = '42501';
    END IF;
    PERFORM set_config('app.demo_purge_tenant', p_tenant::text, true);
    DELETE FROM credits WHERE tenant_id = p_tenant;
    DELETE FROM refunds WHERE tenant_id = p_tenant;
    DELETE FROM topups WHERE tenant_id = p_tenant;
    DELETE FROM link_clicks WHERE tenant_id = p_tenant;
    DELETE FROM tracked_links WHERE tenant_id = p_tenant;
    DELETE FROM journal_postings WHERE tenant_id = p_tenant;
    DELETE FROM journal_entries WHERE tenant_id = p_tenant;
    DELETE FROM ledger_accounts WHERE tenant_id = p_tenant;
    DELETE FROM call_turns WHERE tenant_id = p_tenant;
    DELETE FROM calls WHERE tenant_id = p_tenant;
    DELETE FROM call_tasks WHERE tenant_id = p_tenant;
    DELETE FROM discount_codes WHERE tenant_id = p_tenant;
    DELETE FROM inbound_messages WHERE tenant_id = p_tenant;
    DELETE FROM outbound_messages WHERE tenant_id = p_tenant;
    DELETE FROM journey_events WHERE tenant_id = p_tenant;
    DELETE FROM recovery_journeys WHERE tenant_id = p_tenant;
    DELETE FROM consent_events WHERE tenant_id = p_tenant;
    DELETE FROM consent_attestations WHERE tenant_id = p_tenant;
    DELETE FROM suppression_list WHERE tenant_id = p_tenant;
    DELETE FROM orders WHERE tenant_id = p_tenant;
    DELETE FROM checkouts WHERE tenant_id = p_tenant;
    DELETE FROM customers WHERE tenant_id = p_tenant;
    DELETE FROM webhook_events WHERE tenant_id = p_tenant;
    DELETE FROM webhook_keys WHERE tenant_id = p_tenant;
    DELETE FROM privacy_requests WHERE tenant_id = p_tenant;
    DELETE FROM shopify_oauth_states WHERE tenant_id = p_tenant;
    DELETE FROM shopify_shops WHERE tenant_id = p_tenant;
    DELETE FROM tenant_settings WHERE tenant_id = p_tenant;
    PERFORM set_config('app.demo_purge_tenant', '', true);
    INSERT INTO audit_log (tenant_id, actor_user_id, action, target, meta)
    VALUES (NULL, p_actor, 'platform.demo.reset', 'tenant:' || p_tenant, jsonb_build_object('reason', p_reason));
  END $$;

-- ---------------------------------------------------------------------------
-- Platform operator views (aggregates + read-only drill-down). Every call is
-- re-checked in the DB, needs a reason and writes an audit row.
-- ---------------------------------------------------------------------------
CREATE FUNCTION platform_assert(p_actor uuid, p_reason text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = p_actor AND u.role = 'platform_admin') THEN
      RAISE EXCEPTION 'platform access denied' USING ERRCODE = '42501';
    END IF;
    IF p_reason IS NULL OR length(trim(p_reason)) < 5 THEN
      RAISE EXCEPTION 'platform access requires a reason' USING ERRCODE = '22023';
    END IF;
  END $$;

CREATE FUNCTION platform_merchants_overview(p_actor uuid, p_reason text, p_since timestamptz)
  RETURNS TABLE (tenant_id uuid, name text, is_demo boolean, journeys bigint, contacted bigint, recovered bigint,
                 holdout bigint, holdout_converted bigint, treated_converted bigint, recovered_revenue_minor bigint,
                 fees_minor bigint, wallet_minor bigint, currency text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    PERFORM platform_assert(p_actor, p_reason);
    INSERT INTO audit_log (tenant_id, actor_user_id, action, target, meta)
    VALUES (NULL, p_actor, 'platform.merchants.overview', 'tenants', jsonb_build_object('reason', p_reason, 'since', p_since));
    RETURN QUERY
      SELECT t.id, t.name, t.is_demo,
        (SELECT count(*) FROM recovery_journeys j WHERE j.tenant_id = t.id AND j.started_at >= p_since),
        (SELECT count(DISTINCT m.journey_id) FROM outbound_messages m WHERE m.tenant_id = t.id AND m.created_at >= p_since AND m.status IN ('sent', 'delivered')),
        (SELECT count(*) FROM credits c WHERE c.tenant_id = t.id AND c.status = 'credited' AND c.evaluated_at >= p_since),
        (SELECT count(*) FROM recovery_journeys j WHERE j.tenant_id = t.id AND j.started_at >= p_since AND j.is_holdout),
        (SELECT count(*) FROM recovery_journeys j WHERE j.tenant_id = t.id AND j.started_at >= p_since AND j.is_holdout AND j.status IN ('recovered', 'cancelled')),
        (SELECT count(*) FROM recovery_journeys j WHERE j.tenant_id = t.id AND j.started_at >= p_since AND NOT j.is_holdout AND j.status IN ('recovered', 'cancelled')),
        COALESCE((SELECT sum(c.order_amount_billing_minor) FROM credits c WHERE c.tenant_id = t.id AND c.status = 'credited' AND c.evaluated_at >= p_since), 0)::bigint,
        COALESCE((SELECT sum(c.fee_minor - c.reversed_fee_minor) FROM credits c WHERE c.tenant_id = t.id AND c.status = 'credited' AND c.evaluated_at >= p_since), 0)::bigint,
        COALESCE((SELECT a.balance_minor FROM ledger_accounts a WHERE a.tenant_id = t.id AND a.kind = 'merchant_wallet'), 0)::bigint,
        COALESCE((SELECT a.currency::text FROM ledger_accounts a WHERE a.tenant_id = t.id AND a.kind = 'merchant_wallet'), 'USD')
      FROM tenants t
      -- the public demo operator only ever sees demo merchants, never real tenants
      WHERE t.is_demo OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = p_actor AND u.is_demo)
      ORDER BY t.name;
  END $$;

-- Read-only drill-down: aggregates + recent activity WITHOUT customer PII.
CREATE FUNCTION platform_merchant_detail(p_actor uuid, p_reason text, p_tenant uuid, p_since timestamptz)
  RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE r jsonb;
  BEGIN
    PERFORM platform_assert(p_actor, p_reason);
    IF NOT EXISTS (
      SELECT 1 FROM tenants t WHERE t.id = p_tenant
        AND (t.is_demo OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = p_actor AND u.is_demo))
    ) THEN RETURN NULL; END IF;
    INSERT INTO audit_log (tenant_id, actor_user_id, action, target, meta)
    VALUES (NULL, p_actor, 'platform.merchant.detail', 'tenant:' || p_tenant, jsonb_build_object('reason', p_reason));
    SELECT jsonb_build_object(
      'tenant', (SELECT jsonb_build_object('id', t.id, 'name', t.name, 'isDemo', t.is_demo, 'createdAt', t.created_at) FROM tenants t WHERE t.id = p_tenant),
      'settings', (SELECT jsonb_build_object('feeBps', s.fee_bps, 'holdoutPercent', s.holdout_percent, 'simulatedMode', s.simulated_mode) FROM tenant_settings s WHERE s.tenant_id = p_tenant),
      'journeysByStatus', COALESCE((SELECT jsonb_object_agg(status, n) FROM (SELECT status, count(*) n FROM recovery_journeys WHERE tenant_id = p_tenant AND started_at >= p_since GROUP BY status) x), '{}'::jsonb),
      'callsByOutcome', COALESCE((SELECT jsonb_object_agg(COALESCE(outcome, status), n) FROM (SELECT outcome, status, count(*) n FROM calls WHERE tenant_id = p_tenant AND created_at >= p_since GROUP BY outcome, status) x), '{}'::jsonb),
      'wallet', (SELECT jsonb_build_object('balanceMinor', a.balance_minor, 'currency', a.currency) FROM ledger_accounts a WHERE a.tenant_id = p_tenant AND a.kind = 'merchant_wallet'),
      'recentCredits', COALESCE((SELECT jsonb_agg(x ORDER BY x->>'evaluatedAt' DESC) FROM (
          SELECT jsonb_build_object('reasons', c.reasons, 'feeMinor', c.fee_minor, 'currency', c.fee_currency,
                                    'orderMinor', c.order_amount_billing_minor, 'evaluatedAt', c.evaluated_at) x
          FROM credits c WHERE c.tenant_id = p_tenant AND c.status = 'credited' ORDER BY c.evaluated_at DESC LIMIT 20) y), '[]'::jsonb)
    ) INTO r;
    RETURN r;
  END $$;

REVOKE ALL ON FUNCTION auth_demo_user(text), demo_purge_tenant(uuid, text, uuid), platform_assert(uuid, text),
  platform_merchants_overview(uuid, text, timestamptz), platform_merchant_detail(uuid, text, uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_demo_user(text), demo_purge_tenant(uuid, text, uuid),
  platform_merchants_overview(uuid, text, timestamptz), platform_merchant_detail(uuid, text, uuid, timestamptz) TO app_user;

-- Only tag where we hold a usable token (seeded/uninstalled shops are skipped, not retried forever).
CREATE OR REPLACE FUNCTION credits_to_tag(p_limit int)
  RETURNS TABLE (id uuid, tenant_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT c.id, c.tenant_id FROM credits c JOIN orders o ON o.id = c.order_id
    WHERE c.status = 'credited' AND c.shopify_tagged_at IS NULL AND o.source = 'shopify'
      AND EXISTS (SELECT 1 FROM shopify_shops s WHERE s.tenant_id = c.tenant_id AND s.uninstalled_at IS NULL AND s.access_token_enc IS NOT NULL)
    ORDER BY c.evaluated_at LIMIT p_limit
  $$;

-- Phase 1's tenant list gets the same demo-operator scoping.
CREATE OR REPLACE FUNCTION platform_list_tenants(p_actor uuid, p_reason text, p_ip inet, p_user_agent text)
  RETURNS TABLE (id uuid, name text, slug citext, user_count bigint, created_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE v_demo boolean;
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = p_actor AND u.role = 'platform_admin') THEN
      RAISE EXCEPTION 'platform access denied' USING ERRCODE = '42501';
    END IF;
    IF p_reason IS NULL OR length(trim(p_reason)) < 5 THEN
      RAISE EXCEPTION 'platform access requires a reason' USING ERRCODE = '22023';
    END IF;
    SELECT u.is_demo INTO v_demo FROM users u WHERE u.id = p_actor;
    INSERT INTO audit_log (tenant_id, actor_user_id, action, target, ip, user_agent, meta)
    VALUES (NULL, p_actor, 'platform.tenants.list', 'tenants', p_ip, p_user_agent, jsonb_build_object('reason', p_reason));
    RETURN QUERY
      SELECT t.id, t.name, t.slug, (SELECT count(*) FROM users u WHERE u.tenant_id = t.id), t.created_at
      FROM tenants t WHERE t.is_demo OR NOT v_demo ORDER BY t.created_at DESC;
  END
  $$;

-- Shops whose webhook registration failed: retried by the ticker.
CREATE FUNCTION shops_needing_webhooks(p_limit int)
  RETURNS TABLE (tenant_id uuid, shop_domain citext)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT s.tenant_id, s.shop_domain FROM shopify_shops s
    WHERE NOT s.webhooks_registered AND s.uninstalled_at IS NULL AND s.access_token_enc IS NOT NULL
    ORDER BY s.updated_at LIMIT p_limit
  $$;
REVOKE ALL ON FUNCTION shops_needing_webhooks(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shops_needing_webhooks(int) TO app_user;

-- Down Migration

DROP FUNCTION IF EXISTS shops_needing_webhooks(int);
DROP FUNCTION IF EXISTS platform_merchant_detail(uuid, text, uuid, timestamptz);
DROP FUNCTION IF EXISTS platform_merchants_overview(uuid, text, timestamptz);
DROP FUNCTION IF EXISTS platform_assert(uuid, text);
DROP FUNCTION IF EXISTS demo_purge_tenant(uuid, text, uuid);
DROP FUNCTION IF EXISTS auth_demo_user(text);
ALTER TABLE credits DROP COLUMN IF EXISTS order_amount_billing_minor;
ALTER TABLE fx_rates DROP COLUMN IF EXISTS source;
ALTER TABLE users DROP COLUMN IF EXISTS is_demo;
ALTER TABLE tenants DROP COLUMN IF EXISTS is_demo;
ALTER TABLE tenants DROP COLUMN IF EXISTS seed_meta;
