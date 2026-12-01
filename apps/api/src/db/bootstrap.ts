import { fileURLToPath } from 'node:url';
import pg from 'pg';

/**
 * Creates (or updates) the app_user LOGIN role. Run once per environment as the
 * owner. Kept out of migrations so the password never lands in git.
 * On Neon, the owner role has CREATEROLE so this works there too.
 */
export async function bootstrapRoles(ownerUrl: string, appPassword: string): Promise<void> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    const pw = client.escapeLiteral(appPassword);
    const exists = await client.query(`SELECT 1 FROM pg_roles WHERE rolname = 'app_user'`);
    await client.query(
      exists.rowCount
        ? `ALTER ROLE app_user LOGIN NOBYPASSRLS PASSWORD ${pw}`
        : `CREATE ROLE app_user LOGIN NOBYPASSRLS PASSWORD ${pw}`,
    );
  } finally {
    await client.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const url = process.env.DATABASE_URL_OWNER;
  const pw = process.env.APP_DB_PASSWORD;
  if (!url || !pw) throw new Error('DATABASE_URL_OWNER and APP_DB_PASSWORD are required');
  await bootstrapRoles(url, pw);
  console.warn('app_user role ready');
}
