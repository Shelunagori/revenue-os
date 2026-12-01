-- Up Migration

-- ---------------------------------------------------------------------------
-- Per-tenant journey settings (defaults mirror iSellForYou's flow).
-- ---------------------------------------------------------------------------
CREATE TABLE tenant_settings (
  tenant_id              uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  simulated_mode         boolean NOT NULL DEFAULT true,
  sms1_delay_min         int NOT NULL DEFAULT 30     CHECK (sms1_delay_min BETWEEN 5 AND 1440),
  voice_delay_min        int NOT NULL DEFAULT 120    CHECK (voice_delay_min BETWEEN 10 AND 4320),
  sms2_delay_min         int NOT NULL DEFAULT 1440   CHECK (sms2_delay_min BETWEEN 30 AND 10080),
  journey_ttl_min        int NOT NULL DEFAULT 4320   CHECK (journey_ttl_min BETWEEN 60 AND 20160),
  discount_percent       int NOT NULL DEFAULT 10     CHECK (discount_percent BETWEEN 1 AND 50),
  holdout_percent        int NOT NULL DEFAULT 10     CHECK (holdout_percent BETWEEN 0 AND 50),
  human_threshold_minor  bigint NOT NULL DEFAULT 20000 CHECK (human_threshold_minor >= 0),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CHECK (sms1_delay_min < voice_delay_min AND voice_delay_min < sms2_delay_min AND sms2_delay_min < journey_ttl_min)
);

-- ---------------------------------------------------------------------------
-- Consent ledger: append-only. Current consent = latest event by occurred_at.
-- occurred_at is when the customer acted (source clock), not when we heard.
-- ---------------------------------------------------------------------------
CREATE TABLE consent_events (
  id           bigserial PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  phone_e164   text NOT NULL CHECK (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  channel      text NOT NULL CHECK (channel IN ('sms', 'voice')),
  action       text NOT NULL CHECK (action IN ('granted', 'revoked')),
  source       text NOT NULL CHECK (source IN ('shopify_sms_marketing', 'shopify_checkout_attribute',
                                                'generic_webhook', 'keyword', 'manual')),
  evidence     jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at  timestamptz NOT NULL,
  recorded_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX consent_events_lookup_idx ON consent_events (tenant_id, phone_e164, channel, occurred_at DESC, id DESC);

CREATE FUNCTION consent_events_immutable() RETURNS trigger
  LANGUAGE plpgsql
  AS $$ BEGIN RAISE EXCEPTION 'consent_events is append-only'; END $$;
CREATE TRIGGER consent_events_no_update
  BEFORE UPDATE ON consent_events
  FOR EACH ROW EXECUTE FUNCTION consent_events_immutable();

-- ---------------------------------------------------------------------------
-- Recovery journeys: one per checkout. Driven by next_step/next_step_at.
-- ---------------------------------------------------------------------------
CREATE TABLE recovery_journeys (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  checkout_id        uuid NOT NULL REFERENCES checkouts(id) ON DELETE CASCADE,
  status             text NOT NULL DEFAULT 'scheduled'
                     CHECK (status IN ('scheduled', 'active', 'holdout', 'recovered', 'expired', 'opted_out', 'cancelled')),
  is_holdout         boolean NOT NULL,
  holdout_bucket     int NOT NULL CHECK (holdout_bucket BETWEEN 0 AND 99),
  next_step          text CHECK (next_step IN ('start', 'sms1', 'voice', 'sms2', 'expire')),
  next_step_at       timestamptz,
  started_at         timestamptz NOT NULL,     -- t0: checkout creation
  expires_at         timestamptz NOT NULL,     -- t0 + ttl (attribution window)
  human_requested    boolean NOT NULL DEFAULT false,
  recovered_order_id uuid REFERENCES orders(id) ON DELETE SET NULL,
  ended_at           timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT recovery_journeys_checkout_uniq UNIQUE (checkout_id)
);
CREATE INDEX recovery_journeys_due_idx ON recovery_journeys (next_step_at)
  WHERE status IN ('scheduled', 'active', 'holdout');
CREATE INDEX recovery_journeys_tenant_idx ON recovery_journeys (tenant_id, created_at DESC);

-- Timeline (powers the live UI and is the journey's audit trail).
CREATE TABLE journey_events (
  id          bigserial PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  journey_id  uuid NOT NULL REFERENCES recovery_journeys(id) ON DELETE CASCADE,
  type        text NOT NULL,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX journey_events_tenant_id_idx ON journey_events (tenant_id, id);
CREATE INDEX journey_events_journey_idx ON journey_events (journey_id, id);

-- Outbox of messages. UNIQUE (journey_id, step): a step can never send twice.
CREATE TABLE outbound_messages (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  journey_id           uuid REFERENCES recovery_journeys(id) ON DELETE CASCADE,
  step                 text NOT NULL,
  channel              text NOT NULL DEFAULT 'sms' CHECK (channel IN ('sms')),
  to_e164              text NOT NULL,
  body                 text NOT NULL,
  provider             text NOT NULL CHECK (provider IN ('simulated', 'twilio')),
  provider_message_id  text,
  status               text NOT NULL DEFAULT 'queued'
                       CHECK (status IN ('queued', 'sending', 'sent', 'delivered', 'failed', 'cancelled')),
  error                text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT outbound_messages_step_uniq UNIQUE (journey_id, step)
);
CREATE INDEX outbound_messages_to_idx ON outbound_messages (to_e164, created_at DESC);
CREATE UNIQUE INDEX outbound_messages_provider_id_idx ON outbound_messages (provider, provider_message_id)
  WHERE provider_message_id IS NOT NULL;

CREATE TABLE inbound_messages (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  journey_id           uuid REFERENCES recovery_journeys(id) ON DELETE SET NULL,
  provider             text NOT NULL CHECK (provider IN ('simulated', 'twilio')),
  provider_message_id  text NOT NULL,
  from_e164            text NOT NULL,
  body                 text NOT NULL,
  intent               text NOT NULL CHECK (intent IN ('opt_out', 'opt_in', 'help', 'human', 'other')),
  received_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inbound_messages_idem UNIQUE (tenant_id, provider, provider_message_id)
);

-- Calls to place (AI in Phase 4, or a human closer). One per journey.
CREATE TABLE call_tasks (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  journey_id    uuid NOT NULL REFERENCES recovery_journeys(id) ON DELETE CASCADE,
  target        text NOT NULL CHECK (target IN ('ai', 'human')),
  reason        text NOT NULL,
  to_e164       text NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'done', 'cancelled')),
  not_before    timestamptz NOT NULL,   -- quiet-hours-safe earliest call time
  not_after     timestamptz NOT NULL,   -- end of today's allowed window
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT call_tasks_journey_uniq UNIQUE (journey_id)
);
CREATE INDEX call_tasks_queue_idx ON call_tasks (tenant_id, target, status, not_before);

-- Single-use discount codes issued by SMS 2.
CREATE TABLE discount_codes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  journey_id    uuid NOT NULL REFERENCES recovery_journeys(id) ON DELETE CASCADE,
  code          text NOT NULL,
  percent       int NOT NULL CHECK (percent BETWEEN 1 AND 50),
  provider      text NOT NULL CHECK (provider IN ('local', 'shopify')),
  provider_ref  text,
  status        text NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'redeemed', 'expired')),
  expires_at    timestamptz NOT NULL,
  redeemed_order_id uuid REFERENCES orders(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT discount_codes_journey_uniq UNIQUE (journey_id),
  CONSTRAINT discount_codes_code_uniq UNIQUE (tenant_id, code)
);

-- State/province narrows the timezone in multi-zone countries (quiet hours).
ALTER TABLE checkouts ADD COLUMN province_code text;

-- Orders remember which codes were used (redemption + Phase 5 attribution).
ALTER TABLE orders ADD COLUMN discount_codes text[] NOT NULL DEFAULT '{}';

-- ---------------------------------------------------------------------------
-- RLS + grants
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tenant_settings', 'consent_events', 'recovery_journeys', 'journey_events',
                           'outbound_messages', 'inbound_messages', 'call_tasks', 'discount_codes']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())',
                   t || '_isolation', t);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC, queue_user', t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE ON tenant_settings, recovery_journeys, outbound_messages, inbound_messages,
  call_tasks, discount_codes TO app_user;
GRANT SELECT, INSERT ON consent_events, journey_events TO app_user;
GRANT USAGE ON SEQUENCE consent_events_id_seq, journey_events_id_seq TO app_user;

-- ---------------------------------------------------------------------------
-- Cross-tenant scheduler + inbound routing (SECURITY DEFINER, ids only).
-- ---------------------------------------------------------------------------
CREATE FUNCTION journeys_due(p_now timestamptz, p_limit int)
  RETURNS TABLE (id uuid, tenant_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT j.id, j.tenant_id FROM recovery_journeys j
    WHERE j.status IN ('scheduled', 'active', 'holdout') AND j.next_step_at <= p_now
    ORDER BY j.next_step_at LIMIT p_limit
  $$;

-- Shared sender number: which tenants have texted this phone recently?
CREATE FUNCTION sms_inbound_tenants(p_from text, p_since timestamptz)
  RETURNS TABLE (tenant_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT DISTINCT m.tenant_id FROM outbound_messages m
    WHERE m.to_e164 = p_from AND m.created_at >= p_since
  $$;

-- Twilio status callback: provider id -> tenant.
CREATE FUNCTION outbound_message_tenant(p_provider text, p_provider_message_id text)
  RETURNS TABLE (tenant_id uuid, id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT m.tenant_id, m.id FROM outbound_messages m
    WHERE m.provider = p_provider AND m.provider_message_id = p_provider_message_id
  $$;

REVOKE ALL ON FUNCTION journeys_due(timestamptz, int), sms_inbound_tenants(text, timestamptz),
  outbound_message_tenant(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION journeys_due(timestamptz, int), sms_inbound_tenants(text, timestamptz),
  outbound_message_tenant(text, text) TO app_user;

-- Down Migration

DROP FUNCTION IF EXISTS outbound_message_tenant(text, text);
DROP FUNCTION IF EXISTS sms_inbound_tenants(text, timestamptz);
DROP FUNCTION IF EXISTS journeys_due(timestamptz, int);
ALTER TABLE orders DROP COLUMN IF EXISTS discount_codes;
ALTER TABLE checkouts DROP COLUMN IF EXISTS province_code;
DROP TABLE IF EXISTS discount_codes, call_tasks, inbound_messages, outbound_messages, journey_events,
  recovery_journeys, consent_events, tenant_settings;
DROP FUNCTION IF EXISTS consent_events_immutable();
