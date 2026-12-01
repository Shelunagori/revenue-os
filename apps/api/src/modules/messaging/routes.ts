import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql } from 'kysely';
import { withContext, type Db } from '../../db/client.js';
import { AppError } from '../../lib/errors.js';
import type { Queue } from '../../queue/queue.js';
import type { JourneyDeps } from '../journeys/deps.js';
import { handleInbound } from './inbound.js';
import { verifyTwilioSignature } from './twilio-signature.js';
import { twilioVoiceRoutes } from '../voice/routes.js';

const xml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const twiml = (message: string | null) =>
  `<?xml version="1.0" encoding="UTF-8"?><Response>${message ? `<Message>${xml(message)}</Message>` : ''}</Response>`;

// Delivery status only moves forward.
const RANK: Record<string, number> = {
  queued: 0,
  sending: 1,
  sent: 2,
  delivered: 3,
  failed: 3,
  cancelled: 3,
};
const FROM_TWILIO: Record<string, string> = {
  accepted: 'sent',
  queued: 'sent',
  sending: 'sent',
  sent: 'sent',
  delivered: 'delivered',
  undelivered: 'failed',
  failed: 'failed',
  canceled: 'cancelled',
};

export async function twilioRoutes(
  app: FastifyInstance,
  {
    db,
    queue,
    deps,
    clock = () => new Date(),
  }: { db: Db; queue: Queue; deps: JourneyDeps; clock?: () => Date },
) {
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 64 * 1024 }, (_req, body, done) =>
    done(null, body),
  );
  const noLimit = { config: { rateLimit: false } } as const;

  const verified = (req: FastifyRequest): Record<string, string> => {
    if (!deps.env.TWILIO_AUTH_TOKEN)
      throw new AppError('SERVICE_UNAVAILABLE', 'Twilio is not configured');
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    const params = Object.fromEntries(new URLSearchParams(raw));
    const sig = req.headers['x-twilio-signature'];
    const url = `${deps.env.WEBHOOK_BASE_URL}${req.url}`;
    if (
      !verifyTwilioSignature(
        url,
        params,
        Array.isArray(sig) ? sig[0] : sig,
        deps.env.TWILIO_AUTH_TOKEN,
      )
    ) {
      throw new AppError('FORBIDDEN', 'Invalid Twilio signature');
    }
    return params;
  };

  await twilioVoiceRoutes(app, { db, queue, deps, verified, clock });

  app.post('/sms', noLimit, async (req, reply) => {
    const p = verified(req);
    if (!p.MessageSid || !p.From) throw new AppError('VALIDATION_ERROR', 'Missing Twilio fields');
    const now = clock();
    const since = new Date(now.getTime() - 30 * 86_400_000);
    const { rows } = await sql<{
      tenant_id: string;
    }>`SELECT * FROM sms_inbound_tenants(${p.From}, ${since})`.execute(db);
    const message = rows.length
      ? await handleInbound(
          db,
          queue,
          deps,
          {
            tenantIds: rows.map((r) => r.tenant_id),
            provider: 'twilio',
            providerMessageId: p.MessageSid,
            from: p.From,
            body: p.Body ?? '',
          },
          now,
        )
      : null;
    return reply.code(200).header('content-type', 'text/xml; charset=utf-8').send(twiml(message));
  });

  app.post('/status', noLimit, async (req, reply) => {
    const p = verified(req);
    const status = FROM_TWILIO[p.MessageStatus ?? ''];
    if (!p.MessageSid || !status) return reply.code(204).send();
    const { rows } = await sql<{ tenant_id: string; id: string }>`
      SELECT * FROM outbound_message_tenant('twilio', ${p.MessageSid})`.execute(db);
    const row = rows[0];
    if (!row) return reply.code(204).send();
    await withContext(db, { tenantId: row.tenant_id, userId: null }, async (tx) => {
      const m = await tx
        .selectFrom('outbound_messages')
        .select('status')
        .where('id', '=', row.id)
        .forUpdate()
        .executeTakeFirst();
      if (!m || (RANK[status] ?? 0) <= (RANK[m.status] ?? 0)) return;
      await tx
        .updateTable('outbound_messages')
        .set({
          status,
          error: status === 'failed' ? `twilio_${p.ErrorCode ?? 'unknown'}` : null,
          updated_at: clock(),
        })
        .where('id', '=', row.id)
        .execute();
    });
    return reply.code(204).send();
  });
}
