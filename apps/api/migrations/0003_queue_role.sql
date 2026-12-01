-- Up Migration

-- pg-boss gets its own role that can touch ONLY the pgboss schema (least privilege).
-- LOGIN + password are set out of band by src/db/bootstrap.ts.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'queue_user') THEN
    CREATE ROLE queue_user NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

-- Needed so the migrating role may hand schema ownership to queue_user
-- (on Neon the owner has CREATEROLE + ADMIN on roles it created).
GRANT queue_user TO CURRENT_USER;

CREATE SCHEMA IF NOT EXISTS pgboss AUTHORIZATION queue_user;
ALTER SCHEMA pgboss OWNER TO queue_user;

-- Defense in depth: nothing in public for queue_user, ever.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM queue_user;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM queue_user;
REVOKE CREATE ON SCHEMA public FROM queue_user;

-- Down Migration

DROP SCHEMA IF EXISTS pgboss CASCADE;
