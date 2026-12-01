import { fileURLToPath } from 'node:url';
import pg from 'pg';

/**
 * Creates (or updates) the app_user and queue_user LOGIN roles. Run once per environment as the
 * owner. Kept out of migrations so the password never lands in git.
 * On Neon, the owner role has CREATEROLE so this works there too.
 */
export async function bootstrapRoles(
  ownerUrl: string,
  appPassword: string,
  queuePassword: string,
): Promise<void> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    const roles: [string, string, string][] = [
      ['app_user', appPassword, 'NOBYPASSRLS'],
      // pg-boss role: no privileges outside the pgboss schema (granted by migration 0003).
      ['queue_user', queuePassword, 'NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS'],
    ];
    for (const [role, password, attrs] of roles) {
      const pw = client.escapeLiteral(password);
      const exists = await client.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [role]);
      await client.query(
        `${exists.rowCount ? 'ALTER' : 'CREATE'} ROLE ${role} LOGIN ${attrs} PASSWORD ${pw}`,
      );
    }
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
