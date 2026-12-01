import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { createDb } from './db/client.js';
import type { Env } from './env.js';
import authPlugin from './plugins/auth.js';
import errorsPlugin from './plugins/errors.js';
import { authRoutes } from './modules/auth/routes.js';
import { AuthService } from './modules/auth/service.js';
import { TokenService } from './modules/auth/tokens.js';
import { healthRoutes } from './modules/health/routes.js';
import { platformRoutes } from './modules/platform/routes.js';

export async function buildApp(env: Env): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: env.LOG_LEVEL,
      redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
    },
    genReqId: () => randomUUID(),
    trustProxy: env.TRUST_PROXY,
    bodyLimit: 64 * 1024,
  });

  const db = createDb(env.DATABASE_URL);
  app.addHook('onClose', async () => db.destroy());
  app.addHook('onSend', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });

  await app.register(errorsPlugin);
  await app.register(helmet);
  await app.register(cors, { origin: env.CORS_ORIGINS, credentials: true });
  await app.register(cookie);
  await app.register(rateLimit, {
    global: true,
    max: env.RATE_LIMIT_GLOBAL_PER_MIN,
    timeWindow: '1 minute',
    errorResponseBuilder: (_req, ctx) => ({
      statusCode: 429,
      message: `Too many requests, retry in ${ctx.after}`,
    }),
  });

  const tokens = new TokenService(env.JWT_SECRET, env.JWT_ISSUER, env.ACCESS_TOKEN_TTL_SEC);
  await app.register(authPlugin, { tokens });

  await app.register(healthRoutes, { db, version: env.APP_VERSION });
  await app.register(
    async (v1) => {
      await v1.register(authRoutes, {
        prefix: '/auth',
        service: new AuthService(
          db,
          tokens,
          env.REFRESH_TOKEN_TTL_DAYS,
          env.JWT_SECRET,
          env.REFRESH_REUSE_GRACE_SEC,
        ),
        refreshTtlDays: env.REFRESH_TOKEN_TTL_DAYS,
        authRateLimit: env.RATE_LIMIT_AUTH_PER_MIN,
      });
      await v1.register(platformRoutes, { prefix: '/platform', db });
    },
    { prefix: '/api/v1' },
  );

  return app;
}
