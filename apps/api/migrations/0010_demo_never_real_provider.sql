-- Up Migration

-- Defence in depth for demo accounts (P7-09): a demo tenant can never even STORE an
-- outbound message or a call addressed to a real provider. The application already
-- decides `simulated` at creation (useSimulated) and again at send time; this makes
-- the database refuse the row if either layer ever regresses.
-- SECURITY DEFINER so the lookup on tenants is not subject to the caller's RLS context.
CREATE FUNCTION forbid_demo_real_provider() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF NEW.provider <> 'simulated'
       AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = NEW.tenant_id AND t.is_demo) THEN
      RAISE EXCEPTION 'demo_tenant_real_provider: demo tenants may only use the simulated provider (%)', TG_TABLE_NAME
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END $$;
REVOKE ALL ON FUNCTION forbid_demo_real_provider() FROM PUBLIC;

CREATE TRIGGER outbound_messages_demo_simulated
  BEFORE INSERT OR UPDATE OF provider, tenant_id ON outbound_messages
  FOR EACH ROW EXECUTE FUNCTION forbid_demo_real_provider();

CREATE TRIGGER calls_demo_simulated
  BEFORE INSERT OR UPDATE OF provider, tenant_id ON calls
  FOR EACH ROW EXECUTE FUNCTION forbid_demo_real_provider();

-- Down Migration

DROP TRIGGER IF EXISTS calls_demo_simulated ON calls;
DROP TRIGGER IF EXISTS outbound_messages_demo_simulated ON outbound_messages;
DROP FUNCTION IF EXISTS forbid_demo_real_provider();
