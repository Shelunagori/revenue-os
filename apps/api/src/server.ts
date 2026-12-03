import { buildApp } from './app.js';
import { loadEnv } from './env.js';
import { createDb } from './db/client.js';
import { checkSchema, describeDbUrl, SchemaBehindError } from './db/schema-check.js';

const env = loadEnv();
// Refuse to start on an outdated schema instead of serving 500s.
{
  const db = createDb(env.DATABASE_URL, 1);
  try {
    await checkSchema(db);
  } catch (e) {
    console.error(
      `FATAL ${e instanceof SchemaBehindError ? '' : 'schema check failed: '}${(e as Error).message} [db ${describeDbUrl(env.DATABASE_URL)}]`,
    );
    process.exit(1);
  } finally {
    await db.destroy();
  }
}
const app = await buildApp(env);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void app.close().then(() => process.exit(0));
  });
}

await app.listen({ port: env.PORT, host: env.HOST });
