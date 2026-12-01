-- Up Migration

-- ---------------------------------------------------------------------------
-- Billing settings (ISFY model): percentage of each credited order.
-- ---------------------------------------------------------------------------
ALTER TABLE tenant_settings
  ADD COLUMN fee_bps int NOT NULL DEFAULT 1500 CHECK (fee_bps BETWEEN 0 AND 5000),
  ADD COLUMN billing_currency char(3) NOT NULL DEFAULT 'USD';

-- ---------------------------------------------------------------------------
-- Double-entry ledger. Integer minor units. Every entry sums to zero.
-- ---------------------------------------------------------------------------
CREATE TABLE ledger_accounts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind           text NOT NULL CHECK (kind IN ('merchant_wallet', 'platform_revenue', 'topup_clearing')),
  currency       char(3) NOT NULL,
  balance_minor  bigint NOT NULL DEFAULT 0,   -- cache, maintained ONLY by the posting trigger
  created_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ledger_accounts_kind_uniq UNIQUE (tenant_id, kind)
);

CREATE TABLE journal_entries (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind IN ('topup', 'fee', 'fee_reversal')),
  idempotency_key  text NOT NULL,
  description      text NOT NULL,
  order_id         uuid,           -- plain reference (no FK): ledger rows outlive order redaction
  fx               jsonb,          -- rate used (ECB), stored for audit
  actor_user_id    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT journal_entries_idem UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX journal_entries_tenant_idx ON journal_entries (tenant_id, created_at DESC);

CREATE TABLE journal_postings (
  id            bigserial PRIMARY KEY,
  entry_id      uuid NOT NULL REFERENCES journal_entries(id),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  account_id    uuid NOT NULL REFERENCES ledger_accounts(id),
  amount_minor  bigint NOT NULL CHECK (amount_minor <> 0),
  currency      char(3) NOT NULL
);
CREATE INDEX journal_postings_entry_idx ON journal_postings (entry_id);
CREATE INDEX journal_postings_account_idx ON journal_postings (account_id, id);

-- Immutability: corrections are new (reversing) entries, never edits.
CREATE FUNCTION ledger_immutable() RETURNS trigger
  LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'ledger is append-only'; END $$;
CREATE TRIGGER journal_entries_immutable BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_immutable();
CREATE TRIGGER journal_postings_immutable BEFORE UPDATE OR DELETE ON journal_postings
  FOR EACH ROW EXECUTE FUNCTION ledger_immutable();

-- New accounts always start at zero (balance only moves through postings).
CREATE FUNCTION ledger_account_zero() RETURNS trigger
  LANGUAGE plpgsql AS $$ BEGIN NEW.balance_minor := 0; RETURN NEW; END $$;
CREATE TRIGGER ledger_accounts_zero BEFORE INSERT ON ledger_accounts
  FOR EACH ROW EXECUTE FUNCTION ledger_account_zero();

-- Posting -> account balance (row lock serializes concurrent postings per account).
-- Same currency as the account, same tenant. SECURITY DEFINER: app_user has no UPDATE on balances.
CREATE FUNCTION ledger_apply_posting() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE acc record;
  BEGIN
    SELECT tenant_id, currency INTO acc FROM ledger_accounts WHERE id = NEW.account_id;
    IF acc.tenant_id IS DISTINCT FROM NEW.tenant_id THEN RAISE EXCEPTION 'posting tenant mismatch'; END IF;
    IF acc.currency <> NEW.currency THEN RAISE EXCEPTION 'posting currency % does not match account currency %', NEW.currency, acc.currency; END IF;
    UPDATE ledger_accounts SET balance_minor = balance_minor + NEW.amount_minor WHERE id = NEW.account_id;
    RETURN NEW;
  END $$;
CREATE TRIGGER journal_postings_apply AFTER INSERT ON journal_postings
  FOR EACH ROW EXECUTE FUNCTION ledger_apply_posting();

-- Balanced entry check, at COMMIT (deferred): >= 2 postings, sum = 0.
CREATE FUNCTION journal_assert_balanced(eid uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE s numeric; n int;
  BEGIN
    SELECT COALESCE(SUM(amount_minor), 0), COUNT(*) INTO s, n FROM journal_postings WHERE entry_id = eid;
    IF n < 2 OR s <> 0 THEN
      RAISE EXCEPTION 'journal entry % is unbalanced (sum %, postings %)', eid, s, n;
    END IF;
  END $$;
CREATE FUNCTION journal_postings_check() RETURNS trigger
  LANGUAGE plpgsql AS $$ BEGIN PERFORM journal_assert_balanced(NEW.entry_id); RETURN NULL; END $$;
CREATE FUNCTION journal_entries_check() RETURNS trigger
  LANGUAGE plpgsql AS $$ BEGIN PERFORM journal_assert_balanced(NEW.id); RETURN NULL; END $$;
CREATE CONSTRAINT TRIGGER journal_postings_balanced AFTER INSERT ON journal_postings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION journal_postings_check();
CREATE CONSTRAINT TRIGGER journal_entries_have_postings AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION journal_entries_check();

-- ---------------------------------------------------------------------------
-- FX: ECB daily reference rates (EUR base). Global reference data, not tenant data.
-- ---------------------------------------------------------------------------
CREATE TABLE fx_rates (
  currency    char(3) NOT NULL,
  rate_date   date NOT NULL,
  per_eur     numeric(20, 10) NOT NULL CHECK (per_eur > 0),
  fetched_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (currency, rate_date)
);

-- ---------------------------------------------------------------------------
-- Tracked recovery links (credit reason #1).
-- ---------------------------------------------------------------------------
CREATE TABLE tracked_links (
  token       text PRIMARY KEY CHECK (token ~ '^[A-Za-z0-9]{12}$'),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  journey_id  uuid NOT NULL REFERENCES recovery_journeys(id) ON DELETE CASCADE,
  step        text NOT NULL,
  target_url  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tracked_links_journey_idx ON tracked_links (journey_id);

CREATE TABLE link_clicks (
  id          bigserial PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  token       text NOT NULL REFERENCES tracked_links(token) ON DELETE CASCADE,
  journey_id  uuid NOT NULL REFERENCES recovery_journeys(id) ON DELETE CASCADE,
  is_bot      boolean NOT NULL,   -- link-preview fetchers never count as a click
  clicked_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX link_clicks_journey_idx ON link_clicks (journey_id, clicked_at);

-- ---------------------------------------------------------------------------
-- Credits: one per order we may bill. pending -> credited | not_credited.
-- ---------------------------------------------------------------------------
CREATE TABLE credits (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  order_id            uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  journey_id          uuid NOT NULL REFERENCES recovery_journeys(id) ON DELETE CASCADE,
  status              text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'credited', 'not_credited')),
  reasons             text[] NOT NULL DEFAULT '{}',
  fee_bps             int,
  order_amount_minor  bigint,
  order_currency      char(3),
  fee_minor           bigint,           -- in billing currency
  fee_currency        char(3),
  reversed_fee_minor  bigint NOT NULL DEFAULT 0 CHECK (reversed_fee_minor >= 0),
  fee_entry_id        uuid REFERENCES journal_entries(id),
  shopify_tagged_at   timestamptz,
  evaluated_at        timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT credits_order_uniq UNIQUE (order_id),
  CHECK (fee_minor IS NULL OR reversed_fee_minor <= fee_minor)
);
CREATE INDEX credits_pending_idx ON credits (created_at) WHERE status = 'pending';

CREATE TABLE refunds (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  order_id      uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  source        text NOT NULL CHECK (source IN ('shopify', 'generic')),
  external_id   text NOT NULL,
  amount_minor  bigint NOT NULL CHECK (amount_minor > 0),
  currency      char(3) NOT NULL,
  refunded_at   timestamptz NOT NULL,
  reversal_entry_id uuid REFERENCES journal_entries(id),
  reversed_fee_minor bigint NOT NULL DEFAULT 0,
  outcome       text NOT NULL,     -- reversed | outside_window | not_credited | nothing_left
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT refunds_idem UNIQUE (tenant_id, source, external_id)
);

-- ---------------------------------------------------------------------------
-- Top-ups (Shopify one-time app charges, or simulated).
-- ---------------------------------------------------------------------------
CREATE TABLE topups (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  provider      text NOT NULL CHECK (provider IN ('shopify', 'simulated')),
  amount_minor  bigint NOT NULL CHECK (amount_minor > 0),
  currency      char(3) NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'declined', 'expired')),
  provider_ref  text,
  test          boolean NOT NULL DEFAULT false,
  entry_id      uuid REFERENCES journal_entries(id),
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  confirmed_at  timestamptz
);
CREATE UNIQUE INDEX topups_provider_ref_idx ON topups (provider, provider_ref) WHERE provider_ref IS NOT NULL;

-- ---------------------------------------------------------------------------
-- RLS + least-privilege grants
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ledger_accounts', 'journal_entries', 'journal_postings', 'tracked_links', 'link_clicks',
                           'credits', 'refunds', 'topups']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())',
                   t || '_isolation', t);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC, queue_user', t);
  END LOOP;
END
$$;
REVOKE ALL ON fx_rates FROM PUBLIC, queue_user;

GRANT SELECT, INSERT ON ledger_accounts, journal_entries, journal_postings, tracked_links, link_clicks, refunds TO app_user;
GRANT SELECT, INSERT, UPDATE ON credits, topups TO app_user;
GRANT SELECT, INSERT, UPDATE ON fx_rates TO app_user;
GRANT USAGE ON SEQUENCE journal_postings_id_seq, link_clicks_id_seq TO app_user;
-- NOTE: no UPDATE on ledger_accounts: balances move only via ledger_apply_posting().

-- ---------------------------------------------------------------------------
-- Cross-tenant helpers (ids only)
-- ---------------------------------------------------------------------------
CREATE FUNCTION credits_due(p_limit int)
  RETURNS TABLE (id uuid, tenant_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT c.id, c.tenant_id FROM credits c WHERE c.status = 'pending' ORDER BY c.created_at LIMIT p_limit $$;

CREATE FUNCTION tracked_link_resolve(p_token text)
  RETURNS TABLE (tenant_id uuid, journey_id uuid, target_url text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT l.tenant_id, l.journey_id, l.target_url FROM tracked_links l WHERE l.token = p_token $$;

CREATE FUNCTION topup_tenant(p_id uuid)
  RETURNS TABLE (tenant_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT t.tenant_id FROM topups t WHERE t.id = p_id $$;

CREATE FUNCTION topup_by_ref(p_ref text)
  RETURNS TABLE (tenant_id uuid, id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT t.tenant_id, t.id FROM topups t WHERE t.provider = 'shopify' AND t.provider_ref = p_ref $$;

-- Tagged-but-not-yet-on-Shopify credited orders (retry tagging).
CREATE FUNCTION credits_to_tag(p_limit int)
  RETURNS TABLE (id uuid, tenant_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT c.id, c.tenant_id FROM credits c JOIN orders o ON o.id = c.order_id
    WHERE c.status = 'credited' AND c.shopify_tagged_at IS NULL AND o.source = 'shopify'
    ORDER BY c.evaluated_at LIMIT p_limit
  $$;

REVOKE ALL ON FUNCTION credits_due(int), tracked_link_resolve(text), topup_tenant(uuid), topup_by_ref(text),
  credits_to_tag(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION credits_due(int), tracked_link_resolve(text), topup_tenant(uuid), topup_by_ref(text),
  credits_to_tag(int) TO app_user;

-- Down Migration

DROP FUNCTION IF EXISTS credits_to_tag(int);
DROP FUNCTION IF EXISTS topup_by_ref(text);
DROP FUNCTION IF EXISTS topup_tenant(uuid);
DROP FUNCTION IF EXISTS tracked_link_resolve(text);
DROP FUNCTION IF EXISTS credits_due(int);
DROP TABLE IF EXISTS topups, refunds, credits, link_clicks, tracked_links, fx_rates, journal_postings, journal_entries, ledger_accounts;
DROP FUNCTION IF EXISTS journal_entries_check();
DROP FUNCTION IF EXISTS journal_postings_check();
DROP FUNCTION IF EXISTS journal_assert_balanced(uuid);
DROP FUNCTION IF EXISTS ledger_apply_posting();
DROP FUNCTION IF EXISTS ledger_account_zero();
DROP FUNCTION IF EXISTS ledger_immutable();
ALTER TABLE tenant_settings DROP COLUMN IF EXISTS billing_currency, DROP COLUMN IF EXISTS fee_bps;
