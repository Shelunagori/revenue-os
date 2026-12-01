const host = process.env.TEST_DB_HOST ?? 'localhost:5433';
export const TEST_DB = process.env.TEST_DB_NAME ?? 'revenue_os_test';
export const ADMIN_URL =
  process.env.TEST_DB_ADMIN_URL ?? `postgres://postgres:postgres@${host}/postgres`;
export const OWNER_URL =
  process.env.TEST_DATABASE_URL_OWNER ?? `postgres://postgres:postgres@${host}/${TEST_DB}`;
// Roles are cluster-wide: must match the local dev password or tests would break the dev DB login.
export const APP_PASSWORD = process.env.TEST_APP_DB_PASSWORD ?? 'app_user_dev_pw';
export const APP_URL =
  process.env.TEST_DATABASE_URL ?? `postgres://app_user:${APP_PASSWORD}@${host}/${TEST_DB}`;
export const QUEUE_PASSWORD = process.env.TEST_QUEUE_DB_PASSWORD ?? 'queue_user_dev_pw';
export const QUEUE_URL =
  process.env.TEST_QUEUE_DATABASE_URL ??
  `postgres://queue_user:${QUEUE_PASSWORD}@${host}/${TEST_DB}`;
