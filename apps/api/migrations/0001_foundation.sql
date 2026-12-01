-- Up Migration

-- ---------------------------------------------------------------------------
-- Roles. The app connects as app_user: NOT the table owner, NOT BYPASSRLS,
-- so every query it runs is subject to Row-Level Security. Its LOGIN password
-- is set out of band (src/db/bootstrap.ts), never in a migration.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    CREATE ROLE app_user NOLOGIN;
  END IF;
END
$$;

CREATE EXTENSION IF NOT EXISTS citext;

-- Request context helpers. Values are set per transaction with set_config(..., true).
CREATE FUNCTION app_current_tenant() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;

CREATE FUNCTION app_current_user() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
CREATE TABLE tenants (
  id          uuid PRIMARY KEY,
  name        text NOT NULL,
  slug        citext NOT NULL UNIQUE,
  timezone    text NOT NULL DEFAULT 'UTC',
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id             uuid PRIMARY KEY,
  tenant_id      uuid REFERENCES tenants(id) ON DELETE CASCADE,
  email          citext NOT NULL UNIQUE,
  password_hash  text NOT NULL,
  role           text NOT NULL CHECK (role IN ('owner', 'admin', 'agent', 'platform_admin')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  -- platform_admin belongs to no merchant; every other role belongs to exactly one.
  CONSTRAINT users_tenant_matches_role CHECK (
    (role = 'platform_admin' AND tenant_id IS NULL) OR
    (role <> 'platform_admin' AND tenant_id IS NOT NULL)
  )
);
CREATE INDEX users_tenant_id_idx ON users (tenant_id);

CREATE TABLE refresh_tokens (
  id          uuid PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id   uuid REFERENCES tenants(id) ON DELETE CASCADE,
  family_id   uuid NOT NULL,
  parent_id   uuid REFERENCES refresh_tokens(id) ON DELETE SET NULL,
  token_hash  bytea NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  revoked_at  timestamptz,
  ip          inet,
  user_agent  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refresh_tokens_family_idx ON refresh_tokens (family_id);
CREATE INDEX refresh_tokens_user_idx ON refresh_tokens (user_id);

CREATE TABLE audit_log (
  id             bigserial PRIMARY KEY,
  tenant_id      uuid REFERENCES tenants(id) ON DELETE SET NULL,
  actor_user_id  uuid REFERENCES users(id) ON DELETE SET NULL,
  action         text NOT NULL,
  target         text,
  ip             inet,
  user_agent     text,
  meta           jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_tenant_created_idx ON audit_log (tenant_id, created_at DESC);

-- Append-only, enforced for every role including the owner.
CREATE FUNCTION audit_log_immutable() RETURNS trigger
  LANGUAGE plpgsql
  AS $$ BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;
CREATE TRIGGER audit_log_no_update_delete
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();

-- ---------------------------------------------------------------------------
-- Row-Level Security
-- ---------------------------------------------------------------------------
ALTER TABLE tenants        ENABLE ROW LEVEL SECURITY;
ALTER TABLE users          ENABLE ROW LEVEL SECURITY;
ALTER TABLE refresh_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log      ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenants_isolation ON tenants
  USING (id = app_current_tenant())
  WITH CHECK (id = app_current_tenant());

-- A user sees their own tenant's users, plus always their own row
-- (platform_admin has no tenant).
CREATE POLICY users_isolation ON users
  USING (tenant_id = app_current_tenant() OR id = app_current_user())
  WITH CHECK (tenant_id = app_current_tenant() OR id = app_current_user());

-- Refresh tokens are scoped to the user that owns them.
CREATE POLICY refresh_tokens_owner ON refresh_tokens
  USING (user_id = app_current_user())
  WITH CHECK (user_id = app_current_user());

CREATE POLICY audit_log_read ON audit_log FOR SELECT
  USING (tenant_id = app_current_tenant());
-- Writes may be tenant-less (e.g. failed login for an unknown email) but never
-- attributed to a foreign tenant.
CREATE POLICY audit_log_insert ON audit_log FOR INSERT
  WITH CHECK (tenant_id IS NULL OR tenant_id = app_current_tenant());

-- ---------------------------------------------------------------------------
-- Narrow SECURITY DEFINER lookups for the moments before a tenant is known.
-- They run as the owner (which RLS does not apply to) and return only what the
-- auth flow needs.
-- ---------------------------------------------------------------------------
CREATE FUNCTION auth_user_by_email(p_email citext)
  RETURNS TABLE (id uuid, tenant_id uuid, email citext, password_hash text, role text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$ SELECT u.id, u.tenant_id, u.email, u.password_hash, u.role FROM users u WHERE u.email = p_email $$;

CREATE FUNCTION auth_refresh_by_hash(p_hash bytea)
  RETURNS TABLE (id uuid, user_id uuid, tenant_id uuid, family_id uuid,
                 expires_at timestamptz, used_at timestamptz, revoked_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT t.id, t.user_id, t.tenant_id, t.family_id, t.expires_at, t.used_at, t.revoked_at
    FROM refresh_tokens t WHERE t.token_hash = p_hash
  $$;

-- ---------------------------------------------------------------------------
-- Platform (cross-tenant) access path. The ONLY way app_user can see more than
-- one tenant. Checks the actor in the database (not just the JWT), requires a
-- reason, and writes the audit row in the same transaction.
-- ---------------------------------------------------------------------------
CREATE FUNCTION platform_list_tenants(p_actor uuid, p_reason text, p_ip inet, p_user_agent text)
  RETURNS TABLE (id uuid, name text, slug citext, user_count bigint, created_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  AS $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = p_actor AND u.role = 'platform_admin') THEN
      RAISE EXCEPTION 'platform access denied' USING ERRCODE = '42501';
    END IF;
    IF p_reason IS NULL OR length(trim(p_reason)) < 5 THEN
      RAISE EXCEPTION 'platform access requires a reason' USING ERRCODE = '22023';
    END IF;

    INSERT INTO audit_log (tenant_id, actor_user_id, action, target, ip, user_agent, meta)
    VALUES (NULL, p_actor, 'platform.tenants.list', 'tenants', p_ip, p_user_agent,
            jsonb_build_object('reason', p_reason));

    RETURN QUERY
      SELECT t.id, t.name, t.slug,
             (SELECT count(*) FROM users u WHERE u.tenant_id = t.id),
             t.created_at
      FROM tenants t ORDER BY t.created_at DESC;
  END
  $$;

-- ---------------------------------------------------------------------------
-- Grants (least privilege)
-- ---------------------------------------------------------------------------
REVOKE ALL ON tenants, users, refresh_tokens, audit_log FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON tenants, users, refresh_tokens TO app_user;
GRANT SELECT, INSERT ON audit_log TO app_user;
GRANT USAGE ON SEQUENCE audit_log_id_seq TO app_user;

REVOKE ALL ON FUNCTION auth_user_by_email(citext), auth_refresh_by_hash(bytea),
  platform_list_tenants(uuid, text, inet, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_user_by_email(citext), auth_refresh_by_hash(bytea),
  platform_list_tenants(uuid, text, inet, text) TO app_user;

-- Down Migration

DROP FUNCTION IF EXISTS platform_list_tenants(uuid, text, inet, text);
DROP FUNCTION IF EXISTS auth_refresh_by_hash(bytea);
DROP FUNCTION IF EXISTS auth_user_by_email(citext);
DROP TABLE IF EXISTS audit_log;
DROP FUNCTION IF EXISTS audit_log_immutable();
DROP TABLE IF EXISTS refresh_tokens;
DROP TABLE IF EXISTS users;
DROP TABLE IF EXISTS tenants;
DROP FUNCTION IF EXISTS app_current_user();
DROP FUNCTION IF EXISTS app_current_tenant();
