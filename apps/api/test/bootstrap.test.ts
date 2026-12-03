import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrapRoles } from '../src/db/bootstrap.js';
import { APP_PASSWORD, OWNER_URL, QUEUE_PASSWORD, TEST_DB } from './db-urls.js';
import { ownerQuery } from './helpers.js';

// Neon's owner role is NOT a superuser: it has CREATEROLE and admin rights over the roles
// it manages. Reproduce that locally, since the CI/dev owner is the postgres superuser.
const NEON_LIKE = 'neon_like_owner';
const NEON_PW = 'neon_like_pw';
const neonUrl = () => {
  const u = new URL(OWNER_URL);
  u.username = NEON_LIKE;
  u.password = NEON_PW;
  u.pathname = `/${TEST_DB}`;
  return u.toString();
};

beforeAll(async () => {
  await ownerQuery(`DROP ROLE IF EXISTS ${NEON_LIKE}`);
  await ownerQuery(`CREATE ROLE ${NEON_LIKE} LOGIN CREATEROLE NOSUPERUSER PASSWORD '${NEON_PW}'`);
  await ownerQuery(`GRANT app_user, queue_user TO ${NEON_LIKE} WITH ADMIN OPTION`);
  await ownerQuery(`GRANT CONNECT ON DATABASE ${TEST_DB} TO ${NEON_LIKE}`);
});

afterAll(async () => {
  await ownerQuery(`ALTER ROLE queue_user NOBYPASSRLS`);
  await ownerQuery(`REVOKE app_user, queue_user FROM ${NEON_LIKE}`);
  await ownerQuery(`REVOKE CONNECT ON DATABASE ${TEST_DB} FROM ${NEON_LIKE}`);
  await ownerQuery(`DROP ROLE IF EXISTS ${NEON_LIKE}`);
});

describe('db:bootstrap on a managed Postgres (Neon-like, owner is not a superuser)', () => {
  it('sets LOGIN + password on existing roles without needing superuser', async () => {
    await expect(bootstrapRoles(neonUrl(), APP_PASSWORD, QUEUE_PASSWORD)).resolves.toBeUndefined();
    const { rows } = await ownerQuery(
      `SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname IN ('app_user', 'queue_user') ORDER BY 1`,
    );
    expect(rows).toEqual([
      { rolname: 'app_user', rolcanlogin: true },
      { rolname: 'queue_user', rolcanlogin: true },
    ]);
  });

  it('refuses to finish if a role could bypass RLS (or is superuser / can create roles or DBs)', async () => {
    await ownerQuery(`ALTER ROLE queue_user BYPASSRLS`);
    try {
      await expect(bootstrapRoles(OWNER_URL, APP_PASSWORD, QUEUE_PASSWORD)).rejects.toThrow(
        /queue_user.*bypassrls/i,
      );
    } finally {
      await ownerQuery(`ALTER ROLE queue_user NOBYPASSRLS`);
    }
  });
});
