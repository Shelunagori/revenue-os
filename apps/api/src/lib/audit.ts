import type { Tx } from '../db/client.js';

export interface AuditEntry {
  tenantId: string | null;
  actorUserId: string | null;
  action: string;
  target?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  meta?: Record<string, unknown>;
}

/** Writes inside the caller's transaction so the audit row commits atomically with the change. */
export async function audit(tx: Tx, e: AuditEntry): Promise<void> {
  await tx
    .insertInto('audit_log')
    .values({
      tenant_id: e.tenantId,
      actor_user_id: e.actorUserId,
      action: e.action,
      target: e.target ?? null,
      ip: e.ip ?? null,
      user_agent: e.userAgent?.slice(0, 512) ?? null,
      meta: JSON.stringify(e.meta ?? {}),
    })
    .execute();
}
