import pg from 'pg';
import { bootstrapRoles } from '../src/db/bootstrap.js';
import { migrate } from '../src/db/migrate.js';
import { ADMIN_URL, APP_PASSWORD, OWNER_URL, QUEUE_PASSWORD, TEST_DB } from './db-urls.js';

export default async function setup(): Promise<void> {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();
  await bootstrapRoles(OWNER_URL, APP_PASSWORD, QUEUE_PASSWORD);
  await migrate(OWNER_URL, 'up');
}
