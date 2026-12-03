import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  checkSchema,
  codeMigrations,
  describeDbUrl,
  SchemaBehindError,
} from '../src/db/schema-check.js';
import { runMigrateCli } from '../src/db/migrate.js';
import { APP_URL, OWNER_URL } from './db-urls.js';
import { testDb } from './helpers.js';

describe('describeDbUrl', () => {
  it('shows host, port, database and user, never the password', () => {
    const d = describeDbUrl('postgresql://owner:s3cr3t@ep-x.neon.tech:5432/neondb?sslmode=require');
    expect(d).toBe('ep-x.neon.tech:5432/neondb (user owner)');
    expect(d).not.toContain('s3cr3t');
    expect(describeDbUrl('not a url')).toBe('<unparseable database url>');
  });
});

describe('codeMigrations', () => {
  it('lists the migration files shipped with the code, in order', () => {
    const files = readdirSync(fileURLToPath(new URL('../migrations', import.meta.url)))
      .filter((f) => f.endsWith('.sql'))
      .map((f) => f.replace(/\.sql$/, ''))
      .sort();
    expect(codeMigrations()).toEqual(files);
  });
});

describe('startup schema check', () => {
  it('passes on a database migrated to the latest code migration (as app_user)', async () => {
    await expect(checkSchema(testDb())).resolves.toBeUndefined();
  });

  it('refuses with the missing migration names when the DB is behind', async () => {
    const err = await checkSchema(testDb(), {
      expected: [...codeMigrations(), '9999_future_change'],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SchemaBehindError);
    expect(String((err as Error).message)).toMatch(/9999_future_change/);
    expect(String((err as Error).message)).toMatch(/pnpm db:migrate/);
  });

  it('a DB that predates the check (no schema function) is reported as behind, not crashed on', async () => {
    const err = await checkSchema(testDb(), { fn: 'app_schema_migrations_missing' }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SchemaBehindError);
  });
});

describe('db:migrate CLI', () => {
  it('prints the target (no password) and what it applied; requires DATABASE_URL_OWNER', async () => {
    const lines: string[] = [];
    const applied = await runMigrateCli({ DATABASE_URL_OWNER: OWNER_URL }, (l) => lines.push(l));
    expect(applied).toEqual([]); // test DB is already up to date
    const out = lines.join('\n');
    expect(out).toContain(describeDbUrl(OWNER_URL));
    expect(out).toMatch(/already up to date|applied 0/i);
    const pw = new URL(OWNER_URL).password;
    if (pw) expect(out).not.toContain(`:${pw}@`);
    expect(out).not.toMatch(/:\/\/[^ ]*:[^ ]*@/); // no user:password@ anywhere
    await expect(runMigrateCli({}, () => {})).rejects.toThrow(/DATABASE_URL_OWNER/);
  });

  it('warns loudly when DATABASE_URL points at a different host than DATABASE_URL_OWNER', async () => {
    const lines: string[] = [];
    await runMigrateCli(
      {
        DATABASE_URL_OWNER: OWNER_URL,
        DATABASE_URL: 'postgresql://u:p@other-host.neon.tech/neondb',
      },
      (l) => lines.push(l),
    );
    expect(lines.join('\n')).toMatch(/WARNING.*other-host\.neon\.tech/s);
    void APP_URL;
  });
});
