import { DEFAULT_JOURNEY_SETTINGS, type JourneySettings } from '@revenue-os/shared';
import type { Tx } from '../../db/client.js';

export async function getSettings(tx: Tx, tenantId: string): Promise<JourneySettings> {
  const r = await tx
    .selectFrom('tenant_settings')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  if (!r) return { ...DEFAULT_JOURNEY_SETTINGS };
  return {
    simulatedMode: r.simulated_mode,
    sms1DelayMin: r.sms1_delay_min,
    voiceDelayMin: r.voice_delay_min,
    sms2DelayMin: r.sms2_delay_min,
    journeyTtlMin: r.journey_ttl_min,
    discountPercent: r.discount_percent,
    holdoutPercent: r.holdout_percent,
    humanThresholdMinor: Number(r.human_threshold_minor),
  };
}

export async function saveSettings(tx: Tx, tenantId: string, s: JourneySettings): Promise<void> {
  const row = {
    simulated_mode: s.simulatedMode,
    sms1_delay_min: s.sms1DelayMin,
    voice_delay_min: s.voiceDelayMin,
    sms2_delay_min: s.sms2DelayMin,
    journey_ttl_min: s.journeyTtlMin,
    discount_percent: s.discountPercent,
    holdout_percent: s.holdoutPercent,
    human_threshold_minor: s.humanThresholdMinor,
    updated_at: new Date(),
  };
  await tx
    .insertInto('tenant_settings')
    .values({ tenant_id: tenantId, ...row })
    .onConflict((oc) => oc.column('tenant_id').doUpdateSet(row))
    .execute();
}

export async function isDemoTenant(tx: Tx, tenantId: string): Promise<boolean> {
  return !!(
    await tx.selectFrom('tenants').select('is_demo').where('id', '=', tenantId).executeTakeFirst()
  )?.is_demo;
}

/**
 * Single place deciding simulated vs real providers. A DEMO tenant is always
 * simulated, whatever its settings or the environment say.
 */
export async function useSimulated(
  tx: Tx,
  tenantId: string,
  settings: Pick<JourneySettings, 'simulatedMode'>,
  env: { SIMULATED_MODE_FORCE: boolean },
  realProvider: unknown,
): Promise<boolean> {
  return (
    settings.simulatedMode ||
    env.SIMULATED_MODE_FORCE ||
    !realProvider ||
    (await isDemoTenant(tx, tenantId))
  );
}
