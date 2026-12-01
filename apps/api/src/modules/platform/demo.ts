import { sql } from 'kysely';
import { withContext, type Db } from '../../db/client.js';
import type { Env } from '../../env.js';
import { linkBaseFrom, merchantSpecs, seedMerchant } from '../../seed/generator.js';

/**
 * Reset demo: wipe the demo store (definer function: platform_admin + reason,
 * audited, demo tenants only) and regenerate it from its stored seed parameters,
 * with dates relative to now.
 */
export async function resetDemoTenant(
  db: Db,
  env: Env,
  actorId: string,
  reason: string,
  now: Date,
) {
  const { rows } = await sql<{
    tenant_id: string;
  }>`SELECT tenant_id FROM auth_demo_user('merchant')`.execute(db);
  const tenantId = rows[0]?.tenant_id;
  if (!tenantId) throw new Error('demo merchant is not seeded');
  const meta = await withContext(
    db,
    { tenantId, userId: null },
    async (tx) =>
      (
        await tx
          .selectFrom('tenants')
          .select('seed_meta')
          .where('id', '=', tenantId)
          .executeTakeFirst()
      )?.seed_meta as
        { seed: number; merchants: number; checkouts: number; index: number } | undefined,
  );
  if (!meta) throw new Error('demo tenant has no seed parameters');
  await sql`SELECT demo_purge_tenant(${actorId}::uuid, ${reason}, ${tenantId}::uuid)`.execute(db);
  const opts = { ...meta, now, piiPepper: env.PII_PEPPER, encryptionKey: env.ENCRYPTION_KEY };
  const spec = merchantSpecs(opts).find((m) => m.index === meta.index);
  if (!spec || spec.tenantId !== tenantId)
    throw new Error('seed parameters do not match the demo tenant');
  await seedMerchant(db, spec, opts, linkBaseFrom(env));
  return { tenantId };
}
