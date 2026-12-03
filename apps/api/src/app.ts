import { randomUUID } from 'node:crypto';
import pino, { type DestinationStream } from 'pino';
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
import { operatorRoutes, platformRoutes } from './modules/platform/routes.js';
import { maskPhonesInText, maskPiiDeep, scrubText } from './lib/pii.js';
import { sweepStuckEvents } from './modules/ingestion/inbox.js';
import { processEvent } from './modules/ingestion/processor.js';
import { ingestionApiRoutes, webhookRoutes } from './modules/ingestion/routes.js';
import { HttpShopifyClient, type ShopifyClient } from './modules/shopify/client.js';
import { integrationRoutes } from './modules/shopify/routes.js';
import { DisabledQueue, PgBossQueue, QUEUES, type Queue } from './queue/queue.js';
import type { JourneyDeps } from './modules/journeys/deps.js';
import { advanceJourney, JOURNEY_QUEUES, tickJourneys } from './modules/journeys/engine.js';
import { journeyRoutes } from './modules/journeys/routes.js';
import { SimulatedSmsProvider, TwilioSmsProvider } from './modules/messaging/providers.js';
import { twilioRoutes } from './modules/messaging/routes.js';
import { sendMessage } from './modules/messaging/send.js';
import { createLlmProvider, type LlmProvider } from './modules/llm/providers.js';
import { SimulatedVoiceProvider, TwilioVoiceProvider } from './modules/voice/providers.js';
import { placeAiCall, purgeTranscripts, sweepStaleCalls } from './modules/voice/core.js';
import { voiceApiRoutes } from './modules/voice/routes.js';
import { billingRoutes, linkRoutes } from './modules/billing/routes.js';
import { BILLING_QUEUES, evaluateCredit, tagCreditedOrder } from './modules/billing/credits.js';
import { refreshFx } from './modules/billing/fx-store.js';
import { conversationRoutes } from './modules/conversations/routes.js';
import { overviewRoutes } from './modules/overview/routes.js';
import { retryWebhookRegistration } from './modules/shopify/retry.js';

export interface AppDeps {
  queue?: Queue;
  shopify?: ShopifyClient;
  logStream?: DestinationStream;
  llm?: LlmProvider;
  /** Injected clock for human-facing endpoints (tests); defaults to wall time. */
  clock?: () => Date;
}

export async function buildApp(env: Env, deps: AppDeps = {}): Promise<FastifyInstance> {
  const loggerOptions = {
    level: env.LOG_LEVEL,
    redact: [
      'req.headers.authorization',
      'req.headers.cookie',
      'res.headers["set-cookie"]',
      'req.headers["x-shopify-hmac-sha256"]',
    ],
    // PII never reaches log storage: email/phone fields are masked at any depth.
    formatters: {
      log: (obj: Record<string, unknown>) => maskPiiDeep(obj) as Record<string, unknown>,
    },
    serializers: {
      // error messages and stacks can carry customer data or credentials
      err: (err: Error) => {
        const o = pino.stdSerializers.err(err);
        return { ...o, message: scrubText(o.message ?? ''), stack: scrubText(o.stack ?? '') };
      },
      // keep method/url/ids, but never a phone number from a query string
      req: (req: { method?: string; url?: string; id?: string }) => ({
        method: req.method,
        url: maskPhonesInText(req.url ?? ''),
        reqId: req.id,
      }),
    },
  };
  const app = Fastify({
    logger: deps.logStream ? { ...loggerOptions, stream: deps.logStream } : loggerOptions,
    genReqId: () => randomUUID(),
    trustProxy: env.TRUST_PROXY,
    bodyLimit: 64 * 1024,
  });

  const db = createDb(env.DATABASE_URL);
  const queue: Queue =
    deps.queue ??
    (env.QUEUE_DATABASE_URL ? new PgBossQueue(env.QUEUE_DATABASE_URL) : new DisabledQueue());
  const shopify =
    deps.shopify ??
    new HttpShopifyClient(env.SHOPIFY_API_KEY, env.SHOPIFY_API_SECRET, env.SHOPIFY_API_VERSION);
  const twilioConfigured = Boolean(
    env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM_NUMBER,
  );
  const journeyDeps: JourneyDeps = {
    env,
    shopify,
    simulated: new SimulatedSmsProvider(),
    twilio: twilioConfigured
      ? new TwilioSmsProvider(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN, env.TWILIO_FROM_NUMBER)
      : null,
    llm: deps.llm ?? createLlmProvider(env),
    voice: {
      simulated: new SimulatedVoiceProvider(),
      twilio: twilioConfigured
        ? new TwilioVoiceProvider(
            env.TWILIO_ACCOUNT_SID,
            env.TWILIO_AUTH_TOKEN,
            env.TWILIO_FROM_NUMBER,
          )
        : null,
    },
  };
  const clock = deps.clock ?? (() => new Date());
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
        demoEnabled: env.DEMO_LOGIN_ENABLED,
      });
      await v1.register(platformRoutes, { prefix: '/platform', db });
      await v1.register(operatorRoutes, { prefix: '/platform', db, env, clock });
      await v1.register(integrationRoutes, { prefix: '/integrations', db, env, shopify });
      await v1.register(ingestionApiRoutes, { prefix: '/ingestion', db, queue });
      await v1.register(journeyRoutes, { db, queue, deps: journeyDeps, clock });
      await v1.register(voiceApiRoutes, { db, queue, deps: journeyDeps, clock });
      await v1.register(billingRoutes, { db, deps: journeyDeps, clock });
      await v1.register(overviewRoutes, { db, clock });
      await v1.register(conversationRoutes, { db, clock });
    },
    { prefix: '/api/v1' },
  );
  await app.register(webhookRoutes, { prefix: '/webhooks', db, env, queue });
  await app.register(linkRoutes, { db, clock });
  await app.register(twilioRoutes, {
    prefix: '/webhooks/twilio',
    db,
    queue,
    deps: journeyDeps,
    clock,
  });

  // The worker lives in this process (Render free has no background workers).
  if (env.WORKER_ENABLED) {
    await queue.work(QUEUES.ingestProcess, (data) =>
      processEvent(db, data as { eventId: string; tenantId: string }, new Date(), {
        piiPepper: env.PII_PEPPER,
      }),
    );
    await queue.work(QUEUES.ingestSweep, async () => {
      await sweepStuckEvents(db, queue);
    });
    await queue.schedule(QUEUES.ingestSweep, '* * * * *');
    await queue.work(JOURNEY_QUEUES.tick, async () => {
      await tickJourneys(db, queue);
      await sweepStaleCalls(db);
    });
    await queue.work(JOURNEY_QUEUES.advance, async (data) => {
      await advanceJourney(db, queue, journeyDeps, data as { tenantId: string; journeyId: string });
    });
    await queue.work(JOURNEY_QUEUES.send, (data) =>
      sendMessage(db, journeyDeps, data as { tenantId: string; messageId: string }),
    );
    await queue.schedule(JOURNEY_QUEUES.tick, '* * * * *');
    await queue.work(JOURNEY_QUEUES.placeCall, async (data) => {
      await placeAiCall(db, queue, journeyDeps, data as { tenantId: string; taskId: string });
    });
    await queue.work(JOURNEY_QUEUES.purgeTranscripts, async () => {
      await purgeTranscripts(db);
    });
    await queue.schedule(JOURNEY_QUEUES.purgeTranscripts, '17 3 * * *');
    await queue.work(BILLING_QUEUES.evaluate, (data) =>
      evaluateCredit(db, queue, journeyDeps, data as { tenantId: string; creditId: string }),
    );
    await queue.work(BILLING_QUEUES.tag, (data) =>
      tagCreditedOrder(db, journeyDeps, data as { tenantId: string; creditId: string }),
    );
    await queue.work(BILLING_QUEUES.fx, async () => {
      await refreshFx(db);
    });
    // ECB publishes ~16:00 CET on working days; refresh shortly after and once at boot.
    await queue.schedule(BILLING_QUEUES.fx, '30 15 * * 1-5');
    await queue.enqueue(BILLING_QUEUES.fx, {}, { singletonKey: 'fx-boot' });
    await queue.work('shopify.webhooks_retry', async () => {
      await retryWebhookRegistration(db, journeyDeps);
    });
    await queue.schedule('shopify.webhooks_retry', '*/10 * * * *');
  }
  app.addHook('onClose', async () => queue.stop());

  return app;
}
