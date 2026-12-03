-- Up Migration

-- Startup check: app_user cannot read pgmigrations, so expose only the applied names.
-- The API refuses to start when a migration shipped with the code is missing here.
CREATE FUNCTION app_schema_migrations()
  RETURNS SETOF text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT name FROM pgmigrations ORDER BY name $$;
REVOKE ALL ON FUNCTION app_schema_migrations() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_schema_migrations() TO app_user;

-- Down Migration

DROP FUNCTION IF EXISTS app_schema_migrations();
