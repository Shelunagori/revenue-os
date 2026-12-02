-- Up Migration

-- An AI call whose Twilio status callback never arrives would stay dialing/ringing/
-- in_progress forever (and its call task in_progress). Simulated calls are driven by the
-- demo UI and are left alone. The per-minute tick finds them
-- with this cross-tenant scan (ids only, like call_tasks_due) and closes each one
-- inside the tenant's own RLS context.
CREATE FUNCTION stale_ai_calls(p_before timestamptz, p_limit int)
  RETURNS TABLE (id uuid, tenant_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT c.id, c.tenant_id FROM calls c
    WHERE c.mode = 'ai' AND c.provider = 'twilio'
      AND c.status IN ('dialing', 'ringing', 'in_progress') AND c.updated_at < p_before
    ORDER BY c.updated_at LIMIT p_limit
  $$;
REVOKE ALL ON FUNCTION stale_ai_calls(timestamptz, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION stale_ai_calls(timestamptz, int) TO app_user;
CREATE INDEX calls_open_idx ON calls (updated_at) WHERE status IN ('dialing', 'ringing', 'in_progress');

-- Down Migration

DROP INDEX IF EXISTS calls_open_idx;
DROP FUNCTION IF EXISTS stale_ai_calls(timestamptz, int);
