/**
 * Creates a platform_admin (iSellForYou operator). There is deliberately no API
 * for this: it requires owner DB credentials and leaves an audit row.
 * Usage: PLATFORM_ADMIN_EMAIL=... PLATFORM_ADMIN_PASSWORD=... pnpm platform-admin:create
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { RegisterBody } from '@revenue-os/shared';
import { hashPassword } from '../modules/auth/passwords.js';

const url = process.env.DATABASE_URL_OWNER;
if (!url) throw new Error('DATABASE_URL_OWNER is required');
const { email, password } = RegisterBody.pick({ email: true, password: true }).parse({
  email: process.env.PLATFORM_ADMIN_EMAIL,
  password: process.env.PLATFORM_ADMIN_PASSWORD,
});

const c = new pg.Client({ connectionString: url });
await c.connect();
try {
  const id = randomUUID();
  await c.query('BEGIN');
  await c.query(
    `INSERT INTO users (id, tenant_id, email, password_hash, role) VALUES ($1, NULL, $2, $3, 'platform_admin')`,
    [id, email, await hashPassword(password)],
  );
  await c.query(
    `INSERT INTO audit_log (tenant_id, actor_user_id, action, target, meta) VALUES (NULL, NULL, 'platform.admin_created', $1, '{"via":"cli"}')`,
    [`user:${id}`],
  );
  await c.query('COMMIT');
  console.warn(`platform_admin created: ${email}`);
} catch (e) {
  await c.query('ROLLBACK');
  throw e;
} finally {
  await c.end();
}
