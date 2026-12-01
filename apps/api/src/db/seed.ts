/**
 * Phase 1 seed: one demo merchant + owner login. Idempotent.
 * The large realistic seed (many merchants, checkouts, orders...) lands in Phase 6.
 * Runs as the owner role (DATABASE_URL_OWNER).
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { hashPassword } from '../modules/auth/passwords.js';

export const DEMO_EMAIL = 'demo@revenue-os.dev';

const url = process.env.DATABASE_URL_OWNER;
const password = process.env.DEMO_PASSWORD ?? 'demo-password-123';
if (!url) throw new Error('DATABASE_URL_OWNER is required');

const c = new pg.Client({ connectionString: url });
await c.connect();
try {
  await c.query('BEGIN');
  const existing = await c.query('SELECT id FROM users WHERE email = $1', [DEMO_EMAIL]);
  if (existing.rowCount) {
    console.warn(`demo user already exists: ${DEMO_EMAIL}`);
  } else {
    const tenantId = randomUUID();
    await c.query(
      `INSERT INTO tenants (id, name, slug, timezone) VALUES ($1, 'Demo Store', 'demo-store', 'Europe/Berlin')`,
      [tenantId],
    );
    await c.query(
      `INSERT INTO users (id, tenant_id, email, password_hash, role) VALUES ($1, $2, $3, $4, 'owner')`,
      [randomUUID(), tenantId, DEMO_EMAIL, await hashPassword(password)],
    );
    console.warn(`seeded demo login: ${DEMO_EMAIL}`);
  }
  await c.query('COMMIT');
} catch (e) {
  await c.query('ROLLBACK');
  throw e;
} finally {
  await c.end();
}
