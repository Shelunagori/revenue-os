-- Up Migration

-- New consent sources: the customer said it on a call / told a human closer.
ALTER TABLE consent_events DROP CONSTRAINT consent_events_source_check;
ALTER TABLE consent_events ADD CONSTRAINT consent_events_source_check CHECK (source IN (
  'shopify_sms_marketing', 'shopify_checkout_attribute', 'generic_webhook', 'keyword', 'manual',
  'voice_request', 'human_closer'));

-- A journey can have one AI task and one human task (AI hand-off -> human callback).
ALTER TABLE call_tasks DROP CONSTRAINT call_tasks_journey_uniq;
ALTER TABLE call_tasks ADD CONSTRAINT call_tasks_journey_target_uniq UNIQUE (journey_id, target);

-- Human closer workflow.
ALTER TABLE call_tasks
  ADD COLUMN assigned_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN claimed_at timestamptz,
  ADD COLUMN outcome text,
  ADD COLUMN notes text,
  ADD COLUMN attempts int NOT NULL DEFAULT 0,
  ADD COLUMN completed_at timestamptz;

-- Outbound message steps triggered from a call (link / discount by SMS).
-- (outbound_messages.step is free text; uniqueness per journey+step still holds.)

-- ---------------------------------------------------------------------------
-- Calls: one row per dial attempt (AI or human bridge).
-- ---------------------------------------------------------------------------
CREATE TABLE calls (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  call_task_id       uuid NOT NULL REFERENCES call_tasks(id) ON DELETE CASCADE,
  journey_id         uuid NOT NULL REFERENCES recovery_journeys(id) ON DELETE CASCADE,
  mode               text NOT NULL CHECK (mode IN ('ai', 'human_bridge')),
  provider           text NOT NULL CHECK (provider IN ('simulated', 'twilio')),
  provider_call_sid  text,
  to_e164            text NOT NULL,
  agent_user_id      uuid REFERENCES users(id) ON DELETE SET NULL,
  status             text NOT NULL DEFAULT 'dialing'
                     CHECK (status IN ('dialing', 'ringing', 'in_progress', 'completed', 'no_answer', 'busy',
                                       'failed', 'voicemail', 'cancelled')),
  answered_by        text CHECK (answered_by IN ('human', 'machine', 'unknown')),
  outcome            text CHECK (outcome IN ('will_complete', 'link_sent', 'discount_sent', 'handoff', 'opted_out',
                                             'not_interested', 'no_decision', 'voicemail_hangup', 'error')),
  turns              int NOT NULL DEFAULT 0,
  answered_at        timestamptz,
  ended_at           timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX calls_tenant_idx ON calls (tenant_id, created_at DESC);
CREATE INDEX calls_task_idx ON calls (call_task_id);
CREATE UNIQUE INDEX calls_provider_sid_idx ON calls (provider, provider_call_sid) WHERE provider_call_sid IS NOT NULL;

-- Transcript, kept 30 days (user decision). Customer card-like digits are masked before storage.
CREATE TABLE call_turns (
  id          bigserial PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  call_id     uuid NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  seq         int NOT NULL,
  speaker     text NOT NULL CHECK (speaker IN ('agent', 'customer', 'system')),
  text        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL DEFAULT now() + interval '30 days',
  CONSTRAINT call_turns_seq_uniq UNIQUE (call_id, seq)
);
CREATE INDEX call_turns_expiry_idx ON call_turns (expires_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['calls', 'call_turns']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())',
                   t || '_isolation', t);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC, queue_user', t);
  END LOOP;
END
$$;
GRANT SELECT, INSERT, UPDATE ON calls TO app_user;
GRANT SELECT, INSERT ON call_turns TO app_user;
GRANT USAGE ON SEQUENCE call_turns_id_seq TO app_user;

-- ---------------------------------------------------------------------------
-- Cross-tenant helpers (ids only).
-- ---------------------------------------------------------------------------
-- AI call tasks ready to dial, or whose window passed (dialer reschedules/cancels them).
CREATE FUNCTION call_tasks_due(p_now timestamptz, p_limit int)
  RETURNS TABLE (id uuid, tenant_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT t.id, t.tenant_id FROM call_tasks t
    WHERE t.target = 'ai' AND t.status = 'pending' AND t.not_before <= p_now
    ORDER BY t.not_before LIMIT p_limit
  $$;

-- Twilio voice webhooks carry our call id; resolve its tenant.
CREATE FUNCTION call_tenant(p_call_id uuid)
  RETURNS TABLE (tenant_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT c.tenant_id FROM calls c WHERE c.id = p_call_id $$;

-- 30-day transcript retention, run daily by the worker.
CREATE FUNCTION purge_expired_call_turns(p_now timestamptz)
  RETURNS int
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE n int;
  BEGIN
    DELETE FROM call_turns WHERE expires_at <= p_now;
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
  END
  $$;

REVOKE ALL ON FUNCTION call_tasks_due(timestamptz, int), call_tenant(uuid), purge_expired_call_turns(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION call_tasks_due(timestamptz, int), call_tenant(uuid), purge_expired_call_turns(timestamptz) TO app_user;

-- Redaction must also erase calls + transcripts for the phone.
CREATE OR REPLACE FUNCTION redact_phone(p_tenant uuid, p_phone text, p_hash bytea)
  RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_opted_out boolean;
    n_consent int; n_out int; n_in int; n_calls int; n_dials int;
  BEGIN
    IF p_tenant IS NULL OR p_tenant IS DISTINCT FROM app_current_tenant() THEN
      RAISE EXCEPTION 'redact_phone: tenant mismatch' USING ERRCODE = '42501';
    END IF;
    IF octet_length(p_hash) <> 32 THEN
      RAISE EXCEPTION 'redact_phone: bad hash';
    END IF;

    SELECT EXISTS (
      SELECT 1 FROM (
        SELECT DISTINCT ON (channel) channel, action FROM consent_events
        WHERE tenant_id = p_tenant AND phone_e164 = p_phone
        ORDER BY channel, occurred_at DESC, id DESC
      ) latest WHERE action = 'revoked'
    ) INTO v_opted_out;

    IF v_opted_out THEN
      INSERT INTO suppression_list (tenant_id, phone_hash, reason)
      VALUES (p_tenant, p_hash, 'opted_out')
      ON CONFLICT (tenant_id, phone_hash) DO UPDATE SET suppressed_at = now();
    END IF;

    DELETE FROM consent_events WHERE tenant_id = p_tenant AND phone_e164 = p_phone;
    GET DIAGNOSTICS n_consent = ROW_COUNT;
    DELETE FROM outbound_messages WHERE tenant_id = p_tenant AND to_e164 = p_phone;
    GET DIAGNOSTICS n_out = ROW_COUNT;
    DELETE FROM inbound_messages WHERE tenant_id = p_tenant AND from_e164 = p_phone;
    GET DIAGNOSTICS n_in = ROW_COUNT;
    DELETE FROM calls WHERE tenant_id = p_tenant AND to_e164 = p_phone;   -- cascades call_turns
    GET DIAGNOSTICS n_dials = ROW_COUNT;
    DELETE FROM call_tasks WHERE tenant_id = p_tenant AND to_e164 = p_phone;
    GET DIAGNOSTICS n_calls = ROW_COUNT;

    RETURN jsonb_build_object('suppressed', v_opted_out, 'consent_events', n_consent,
      'outbound_messages', n_out, 'inbound_messages', n_in, 'call_tasks', n_calls, 'calls', n_dials);
  END
  $$;

-- Down Migration

DROP FUNCTION IF EXISTS purge_expired_call_turns(timestamptz);
DROP FUNCTION IF EXISTS call_tenant(uuid);
DROP FUNCTION IF EXISTS call_tasks_due(timestamptz, int);
DROP TABLE IF EXISTS call_turns, calls;
ALTER TABLE call_tasks DROP COLUMN IF EXISTS completed_at, DROP COLUMN IF EXISTS attempts, DROP COLUMN IF EXISTS notes,
  DROP COLUMN IF EXISTS outcome, DROP COLUMN IF EXISTS claimed_at, DROP COLUMN IF EXISTS assigned_user_id;
ALTER TABLE call_tasks DROP CONSTRAINT IF EXISTS call_tasks_journey_target_uniq;
ALTER TABLE call_tasks ADD CONSTRAINT call_tasks_journey_uniq UNIQUE (journey_id);
