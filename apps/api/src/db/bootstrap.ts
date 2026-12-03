import { fileURLToPath } from 'node:url';
import pg from 'pg';

/**
 * Creates (or updates) the app_user and queue_user LOGIN roles. Run once per environment as the
 * owner. Kept out of migrations so the password never lands in git.
 *
 * Works on managed Postgres (Neon) where the owner is NOT a superuser: Postgres 16 refuses
 * `ALTER ROLE … NOSUPERUSER / NOBYPASSRLS` from a non-superuser even when nothing changes. So we
 * only set LOGIN + PASSWORD (new roles already default to no superuser, no BYPASSRLS, no
 * CREATEDB/CREATEROLE), then VERIFY those attributes and refuse to finish if any is set. The
 * guarantee ("the app can never bypass RLS") is checked instead of asserted.
 */
export async function bootstrapRoles(
  ownerUrl: string,
  appPassword: string,
  queuePassword: string,
): Promise<void> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    const roles: [string, string][] = [
      ['app_user', appPassword],
      // pg-boss role: no privileges outside the pgboss schema (granted by migration 0003).
      ['queue_user', queuePassword],
    ];
    for (const [role, password] of roles) {
      const pw = client.escapeLiteral(password);
      const exists = await client.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [role]);
      await client.query(
        `${exists.rowCount ? 'ALTER' : 'CREATE'} ROLE ${role} LOGIN PASSWORD ${pw}`,
      );
    }
    const { rows } = await client.query<{
      rolname: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
    }>(
      `SELECT rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole
         FROM pg_roles WHERE rolname IN ('app_user', 'queue_user')`,
    );
    const unsafe = rows.flatMap((r) =>
      (['rolsuper', 'rolbypassrls', 'rolcreatedb', 'rolcreaterole'] as const)
        .filter((k) => r[k])
        .map((k) => `${r.rolname} has ${k.slice(3).toUpperCase()}`),
    );
    if (unsafe.length)
      throw new Error(
        `Refusing to continue: ${unsafe.join(', ')}. Remove it as a superuser ` +
          `(e.g. ALTER ROLE queue_user NOBYPASSRLS) and run db:bootstrap again.`,
      );
  } finally {
    await client.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const url = process.env.DATABASE_URL_OWNER;
  const pw = process.env.APP_DB_PASSWORD;
  const qpw = process.env.QUEUE_DB_PASSWORD;
  if (!url || !pw || !qpw)
    throw new Error('DATABASE_URL_OWNER, APP_DB_PASSWORD and QUEUE_DB_PASSWORD are required');
  await bootstrapRoles(url, pw, qpw);
  console.warn('app_user and queue_user roles ready');
}
