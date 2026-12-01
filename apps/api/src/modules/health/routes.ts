import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { HealthResponse } from '@revenue-os/shared';
import type { Db } from '../../db/client.js';

const started = Date.now();

export async function healthRoutes(
  app: FastifyInstance,
  opts: { db: Db; version: string },
): Promise<void> {
  // Exempt from rate limiting: the web app and UptimeRobot poll it.
  app.get('/health', { config: { rateLimit: false } }, async (_req, reply) => {
    let db: HealthResponse['db'] = 'ok';
    try {
      await sql`SELECT 1`.execute(opts.db);
    } catch {
      db = 'down';
    }
    const body: HealthResponse = {
      status: db === 'ok' ? 'ok' : 'degraded',
      db,
      version: opts.version,
      uptimeSec: Math.round((Date.now() - started) / 1000),
    };
    return reply.code(db === 'ok' ? 200 : 503).send(body);
  });
}
