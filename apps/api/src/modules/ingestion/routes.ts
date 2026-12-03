import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql } from 'kysely';
import {
  GenericWebhookEvent,
  ShopDomain,
  WebhookEventsQuery,
  type WebhookEventsResponse,
} from '@revenue-os/shared';
import { withContext, type Db } from '../../db/client.js';
import type { Env } from '../../env.js';
import { decrypt } from '../../lib/crypto.js';
import { decodeCursor, effectiveDir, keysetWhere, pageFrom } from '../../lib/paging.js';
import { AppError, parse } from '../../lib/errors.js';
import { QUEUES, type Queue } from '../../queue/queue.js';
import { audit } from '../../lib/audit.js';
import { z } from 'zod';
import { acceptEvent } from './inbox.js';
import { PRIVACY_TOPICS } from './processor.js';
import { verifyGenericSignature, verifyShopifyWebhook } from './signatures.js';

const header = (req: FastifyRequest, name: string): string | undefined => {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
};

function parseJson(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new AppError('VALIDATION_ERROR', 'Body is not valid JSON');
  }
}

/**
 * Public webhook receivers. Signature-gated instead of rate-limited, raw body
 * kept for HMAC, 1 MB limit (large Shopify orders).
 */
export async function webhookRoutes(
  app: FastifyInstance,
  { db, env, queue }: { db: Db; env: Env; queue: Queue },
): Promise<void> {
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 1024 * 1024 }, (_req, body, done) =>
    done(null, body),
  );
  const noLimit = { config: { rateLimit: false } } as const;

  app.post('/shopify', noLimit, async (req, reply) => {
    if (!env.SHOPIFY_API_SECRET)
      throw new AppError('SERVICE_UNAVAILABLE', 'Shopify app is not configured');
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!verifyShopifyWebhook(raw, header(req, 'x-shopify-hmac-sha256'), env.SHOPIFY_API_SECRET)) {
      throw new AppError('UNAUTHORIZED', 'Invalid webhook signature');
    }
    const topic = header(req, 'x-shopify-topic');
    const webhookId = header(req, 'x-shopify-webhook-id');
    const shop = ShopDomain.safeParse(header(req, 'x-shopify-shop-domain'));
    if (!topic || !webhookId || !shop.success)
      throw new AppError('VALIDATION_ERROR', 'Missing or invalid Shopify headers');
    const payload = parseJson(raw);

    const { rows } = await sql<{ tenant_id: string; uninstalled_at: Date | null }>`
      SELECT * FROM shopify_shop_tenant(${shop.data})`.execute(db);
    const owner = rows[0];
    // Unknown shop, or uninstalled shop sending non-privacy topics: ack so Shopify stops retrying.
    if (!owner || (owner.uninstalled_at && !PRIVACY_TOPICS.has(topic))) {
      req.log.info({ topic }, 'shopify webhook dropped (unknown or uninstalled shop)');
      return reply.code(200).send({ status: 'ignored' });
    }

    const { duplicate } = await acceptEvent(db, queue, {
      tenantId: owner.tenant_id,
      source: 'shopify',
      topic,
      externalId: webhookId,
      occurredAt: header(req, 'x-shopify-triggered-at') ?? null,
      payload,
    });
    return reply.code(200).send({ status: duplicate ? 'duplicate' : 'accepted' });
  });

  app.post('/generic', noLimit, async (req, reply) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const keyId = header(req, 'x-revos-key-id');
    const unauthorized = () => new AppError('UNAUTHORIZED', 'Invalid webhook signature');
    if (!keyId || !/^whk_[A-Za-z0-9]{16,64}$/.test(keyId)) throw unauthorized();

    const { rows } = await sql<{ tenant_id: string; secret_enc: string }>`
      SELECT * FROM webhook_key_lookup(${keyId})`.execute(db);
    const key = rows[0];
    if (!key) throw unauthorized();
    const verdict = verifyGenericSignature(
      raw,
      header(req, 'x-revos-timestamp'),
      header(req, 'x-revos-signature'),
      decrypt(key.secret_enc, env.ENCRYPTION_KEY),
    );
    if (verdict !== 'ok') throw unauthorized();

    const event = parse(GenericWebhookEvent, parseJson(raw));
    const { duplicate } = await acceptEvent(db, queue, {
      tenantId: key.tenant_id,
      source: 'generic',
      topic: event.type,
      externalId: event.id,
      occurredAt: event.occurred_at,
      payload: event,
    });
    return reply.code(duplicate ? 200 : 202).send({ status: duplicate ? 'duplicate' : 'accepted' });
  });
}

export async function ingestionApiRoutes(
  app: FastifyInstance,
  { db, queue }: { db: Db; queue: Queue },
): Promise<void> {
  // Replay a failed delivery after fixing the cause (owner/admin).
  app.post<{ Params: { id: string } }>(
    '/events/:id/replay',
    { preHandler: app.requireRole('owner', 'admin') },
    async (req, reply) => {
      const id = parse(z.string().uuid(), req.params.id);
      const ok = await withContext(
        db,
        { tenantId: req.auth!.tenantId, userId: req.auth!.userId },
        async (tx) => {
          const r = await tx
            .updateTable('webhook_events')
            .set({ status: 'pending', attempts: 0, last_error: null })
            .where('id', '=', id)
            .where('status', '=', 'failed')
            .returning('id')
            .executeTakeFirst();
          if (r)
            await audit(tx, {
              tenantId: req.auth!.tenantId,
              actorUserId: req.auth!.userId,
              action: 'ingestion.event_replayed',
              target: `event:${id}`,
            });
          return !!r;
        },
      );
      if (!ok) throw new AppError('NOT_FOUND', 'No failed event with this id');
      await queue.enqueue(
        QUEUES.ingestProcess,
        { eventId: id, tenantId: req.auth!.tenantId! },
        { singletonKey: id },
      );
      return reply.code(202).send({ status: 'pending' });
    },
  );

  app.get(
    '/events',
    { preHandler: app.requireRole('owner', 'admin', 'agent') },
    async (req): Promise<WebhookEventsResponse> => {
      const q = parse(WebhookEventsQuery, req.query);
      return withContext(
        db,
        { tenantId: req.auth!.tenantId, userId: req.auth!.userId },
        async (tx) => {
          const cursor = q.cursor ? decodeCursor(q.cursor) : undefined;
          const S = sql`(extract(epoch FROM received_at) * 1000000)::bigint`;
          const where = [sql`true`];
          if (q.status) where.push(sql`status = ${q.status}`);
          if (q.q)
            where.push(sql`topic ILIKE ${`%${q.q.replace(/[\\%_]/g, (m: string) => `\\${m}`)}%`}`);
          const paged = cursor ? [...where, keysetWhere(S, sql`id`, cursor, q.dir)] : where;
          const dir = effectiveDir(q.dir, cursor) === 'asc' ? sql`ASC` : sql`DESC`;
          const [rows, counts] = await Promise.all([
            sql<{
              id: string;
              source: 'shopify' | 'generic';
              topic: string;
              status: WebhookEventsResponse['items'][number]['status'];
              attempts: number;
              last_error: string | null;
              received_at: Date;
              processed_at: Date | null;
              s: string;
            }>`SELECT id, source, topic, status, attempts, last_error, received_at, processed_at, ${S}::text AS s
            FROM webhook_events WHERE ${sql.join(paged, sql` AND `)}
            ORDER BY ${S} ${dir}, id ${dir} LIMIT ${q.limit + 1}`.execute(tx),
            sql<{ all: number; failed: number; total: number }>`SELECT count(*)::int AS all,
              count(*) FILTER (WHERE status = 'failed')::int AS failed,
              count(*) FILTER (WHERE ${sql.join(where, sql` AND `)})::int AS total
            FROM webhook_events`.execute(tx),
          ]);
          const p = pageFrom(rows.rows, {
            limit: q.limit,
            cursor,
            key: (r) => [Number(r.s), r.id],
          });
          const c = counts.rows[0] ?? { all: 0, failed: 0, total: 0 };
          return {
            items: p.rows.map((r) => ({
              id: r.id,
              source: r.source,
              topic: r.topic,
              status: r.status,
              attempts: r.attempts,
              lastError: r.last_error,
              receivedAt: r.received_at.toISOString(),
              processedAt: r.processed_at ? r.processed_at.toISOString() : null,
            })),
            nextCursor: p.nextCursor,
            prevCursor: p.prevCursor,
            total: c.total,
            counts: { all: c.all, failed: c.failed },
          };
        },
      );
    },
  );
}
