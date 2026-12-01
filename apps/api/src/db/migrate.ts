import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { runner } from 'node-pg-migrate';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations');

/** Runs as the owner role over a DIRECT (non-pooled) connection. */
export async function migrate(ownerUrl: string, direction: 'up' | 'down' = 'up'): Promise<void> {
  await runner({
    databaseUrl: ownerUrl,
    dir,
    direction,
    migrationsTable: 'pgmigrations',
    count: direction === 'down' ? 1 : Infinity,
    log: () => {},
    singleTransaction: true,
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const url = process.env.DATABASE_URL_OWNER;
  if (!url) throw new Error('DATABASE_URL_OWNER is required');
  await migrate(url, process.argv[2] === 'down' ? 'down' : 'up');
  console.warn('migrations applied');
}
