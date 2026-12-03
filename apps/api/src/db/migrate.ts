import { fileURLToPath } from 'node:url';
import { runner } from 'node-pg-migrate';
import { describeDbUrl, MIGRATIONS_DIR } from './schema-check.js';

/** Runs as the owner role over a DIRECT (non-pooled) connection. Returns applied names. */
export async function migrate(
  ownerUrl: string,
  direction: 'up' | 'down' = 'up',
): Promise<string[]> {
  const ran = await runner({
    databaseUrl: ownerUrl,
    dir: MIGRATIONS_DIR,
    direction,
    migrationsTable: 'pgmigrations',
    count: direction === 'down' ? 1 : Infinity,
    log: () => {},
    singleTransaction: true,
  });
  return ran.map((m) => m.name);
}

/**
 * `pnpm db:migrate`: reads ONLY DATABASE_URL_OWNER (the owner role, direct connection).
 * Prints the target (host/db/user, no password) and every migration applied, and warns
 * when DATABASE_URL points elsewhere, so a run against the wrong database is obvious.
 */
export async function runMigrateCli(
  env: Record<string, string | undefined>,
  log: (line: string) => void,
  direction: 'up' | 'down' = 'up',
): Promise<string[]> {
  const url = env.DATABASE_URL_OWNER;
  if (!url) throw new Error('DATABASE_URL_OWNER is required (db:migrate ignores DATABASE_URL)');
  const target = describeDbUrl(url);
  log(`db:migrate ${direction} -> ${target}`);
  if (env.DATABASE_URL) {
    const appHost = describeDbUrl(env.DATABASE_URL)
      .split('/')[0]!
      .replace(/-pooler/, '');
    const ownerHost = target.split('/')[0]!.replace(/-pooler/, '');
    if (appHost.split(':')[0] !== ownerHost.split(':')[0])
      log(
        `WARNING: DATABASE_URL points at ${describeDbUrl(env.DATABASE_URL)}, but migrations run on ${target}. ` +
          'Set DATABASE_URL_OWNER for the database you mean to migrate.',
      );
  }
  const applied = await migrate(url, direction);
  log(
    applied.length
      ? `applied ${applied.length}: ${applied.join(', ')}`
      : 'already up to date (applied 0)',
  );
  return applied;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await runMigrateCli(
    process.env,
    (l) => console.warn(l),
    process.argv[2] === 'down' ? 'down' : 'up',
  );
}
