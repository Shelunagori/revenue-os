-- Up Migration

-- ---------------------------------------------------------------------------
-- 1. Merchant attestation (mirrors iSellForYou): the merchant confirms once that
--    their checkout/signup forms collect consent to be called, including by an AI
--    voice. Insert-only; current state = latest row.
-- ---------------------------------------------------------------------------
CREATE TABLE consent_attestations (
  id                 bigserial PRIMARY KEY,
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind               text NOT NULL CHECK (kind IN ('voice_calls_incl_ai')),
  action             text NOT NULL CHECK (action IN ('attested', 'withdrawn')),
  statement_version  text NOT NULL,
  statement          text NOT NULL,
  actor_user_id      uuid NOT NULL REFERENCES users(id),
  ip                 inet,
  user_agent         text,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX consent_attestations_lookup_idx ON consent_attestations (tenant_id, kind, created_at DESC, id DESC);
CREATE TRIGGER consent_attestations_no_update
  BEFORE UPDATE ON consent_attestations
  FOR EACH ROW EXECUTE FUNCTION consent_events_immutable();

-- ---------------------------------------------------------------------------
-- 2. Deferred sends: a queued message waits for send_after (next allowed window).
-- ---------------------------------------------------------------------------
ALTER TABLE outbound_messages ADD COLUMN send_after timestamptz;
CREATE INDEX outbound_messages_due_idx ON outbound_messages (send_after) WHERE status = 'queued';

CREATE FUNCTION messages_due(p_now timestamptz, p_limit int)
  RETURNS TABLE (id uuid, tenant_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT m.id, m.tenant_id FROM outbound_messages m
    WHERE m.status = 'queued'
      AND COALESCE(m.send_after, m.created_at + interval '2 minutes') <= p_now
    ORDER BY COALESCE(m.send_after, m.created_at) LIMIT p_limit
  $$;

-- ---------------------------------------------------------------------------
-- 3. Suppression list: survives GDPR redaction. Only a keyed hash of the phone.
-- ---------------------------------------------------------------------------
CREATE TABLE suppression_list (
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  phone_hash     bytea NOT NULL CHECK (octet_length(phone_hash) = 32),
  reason         text NOT NULL CHECK (reason IN ('opted_out')),
  suppressed_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, phone_hash)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['consent_attestations', 'suppression_list']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())',
                   t || '_isolation', t);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC, queue_user', t);
  END LOOP;
END
$$;
GRANT SELECT, INSERT ON consent_attestations, suppression_list TO app_user;
GRANT USAGE ON SEQUENCE consent_attestations_id_seq TO app_user;

-- Erase every trace of a phone for the CURRENT tenant, keeping only the keyed hash
-- if the person had opted out. Runs as owner so app_user needs no DELETE on the
-- append-only ledger; refuses to touch any tenant but the caller's.
CREATE FUNCTION redact_phone(p_tenant uuid, p_phone text, p_hash bytea)
  RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  DECLARE
    v_opted_out boolean;
    v_counts jsonb;
    n_consent int; n_out int; n_in int; n_calls int;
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
    DELETE FROM call_tasks WHERE tenant_id = p_tenant AND to_e164 = p_phone;
    GET DIAGNOSTICS n_calls = ROW_COUNT;

    v_counts := jsonb_build_object('suppressed', v_opted_out, 'consent_events', n_consent,
      'outbound_messages', n_out, 'inbound_messages', n_in, 'call_tasks', n_calls);
    RETURN v_counts;
  END
  $$;

REVOKE ALL ON FUNCTION messages_due(timestamptz, int), redact_phone(uuid, text, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION messages_due(timestamptz, int), redact_phone(uuid, text, bytea) TO app_user;

-- Down Migration

DROP FUNCTION IF EXISTS redact_phone(uuid, text, bytea);
DROP FUNCTION IF EXISTS messages_due(timestamptz, int);
DROP TABLE IF EXISTS suppression_list, consent_attestations;
ALTER TABLE outbound_messages DROP COLUMN IF EXISTS send_after;
