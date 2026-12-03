/**
 * Seeds the demo platform: ~25 merchants (80% US), ~20k checkouts over the last
 * 60 days, dates relative to now. Runs locally against any Postgres (e.g. Neon),
 * as the RLS-bound app role, then verifies every business invariant.
 *
 *   DATABASE_URL=... PII_PEPPER=... pnpm db:seed [--merchants 25] [--checkouts 20000] [--seed 42]
 */
import { parseArgs } from 'node:util';
import { sql } from 'kysely';
import { createDb } from '../db/client.js';
import { DEFAULT_SEED, seedPlatform, verifySeed } from '../seed/generator.js';
import { linkBaseFrom } from '../lib/links.js';

const { values } = parseArgs({
  options: {
    merchants: { type: 'string', default: String(DEFAULT_SEED.merchants) },
    checkouts: { type: 'string', default: String(DEFAULT_SEED.checkouts) },
    seed: { type: 'string', default: String(DEFAULT_SEED.seed) },
  },
});
const url = process.env.DATABASE_URL;
const pepper = process.env.PII_PEPPER;
if (!url || !pepper) throw new Error('DATABASE_URL (app_user) and PII_PEPPER are required');

const db = createDb(url, 4);
const existing = await sql<{
  n: number;
}>`SELECT count(*)::int AS n FROM auth_demo_user('merchant')`.execute(db);
if (existing.rows[0]!.n > 0) {
  console.error(
    'Demo data already exists. Use "Reset demo" as the operator, or seed a fresh database.',
  );
  process.exit(1);
}
const opts = {
  merchants: Number(values.merchants),
  checkouts: Number(values.checkouts),
  seed: Number(values.seed),
  now: new Date(),
  piiPepper: pepper,
  encryptionKey: process.env.ENCRYPTION_KEY ?? '',
};
const t = Date.now();
const res = await seedPlatform(
  db,
  opts,
  linkBaseFrom({
    LINK_BASE_URL: process.env.LINK_BASE_URL,
    APP_URL: process.env.APP_URL ?? 'http://localhost:3000',
  }),
);
console.warn(
  `seeded ${res.merchants.length} merchants in ${((Date.now() - t) / 1000).toFixed(1)}s; verifying...`,
);
const v = await verifySeed(
  db,
  res.merchants.map((m) => m.tenantId),
  opts.now,
  pepper,
);
console.warn(JSON.stringify(v.stats));
if (v.failures.length) {
  console.error('INVARIANT FAILURES:\n' + v.failures.join('\n'));
  process.exit(1);
}
console.warn(
  'all invariants hold. Demo logins: "Try as Merchant" / "Try as Operator" on the landing page.',
);
await db.destroy();
