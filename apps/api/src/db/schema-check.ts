import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import type { Db } from './client.js';

export const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../migrations',
);

/** Migration names shipped with this build (file names without .sql), in order. */
export function codeMigrations(dir = MIGRATIONS_DIR): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .map((f) => f.replace(/\.sql$/, ''))
    .sort();
}

/** "host:port/db (user u)": safe to print, never includes the password. */
export function describeDbUrl(url: string): string {
  try {
    const u = new URL(url);
    if (!u.hostname) throw new Error('no host');
    return `${u.host}${u.pathname}${u.username ? ` (user ${decodeURIComponent(u.username)})` : ''}`;
  } catch {
    return '<unparseable database url>';
  }
}

export class SchemaBehindError extends Error {
  constructor(readonly missing: string[]) {
    super(
      `Database schema is behind this build: missing migration(s) ${missing.join(', ')}. ` +
        'Run `pnpm db:migrate` with DATABASE_URL_OWNER set to THIS database, then restart.',
    );
  }
}

/**
 * Refuse to serve on an outdated schema (instead of 500s on missing columns).
 * Runs as app_user through the SECURITY DEFINER app_schema_migrations() (migration 0015);
 * a database without that function predates it and is reported as behind.
 */
export async function checkSchema(
  db: Db,
  opts: { expected?: string[]; fn?: string } = {},
): Promise<void> {
  const expected = opts.expected ?? codeMigrations();
  const fn = opts.fn ?? 'app_schema_migrations';
  let applied: Set<string>;
  try {
    const { rows } = await sql<{ name: string }>`SELECT n AS name FROM ${sql.raw(
      `${fn.replace(/[^a-z_]/g, '')}()`,
    )} AS n`.execute(db);
    applied = new Set(rows.map((r) => r.name));
  } catch (e) {
    if ((e as { code?: string }).code === '42883')
      throw new SchemaBehindError(expected.filter((m) => m >= '0015'));
    throw e;
  }
  const missing = expected.filter((m) => !applied.has(m));
  if (missing.length) throw new SchemaBehindError(missing);
}
