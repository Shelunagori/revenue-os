import { createHash } from 'node:crypto';

/**
 * Deterministic 0..99 bucket per (tenant, customer). The same customer always
 * lands in the same group within a tenant, so holdout assignment is stable
 * across checkouts and reproducible for attribution (Phase 5).
 */
export function holdoutBucket(tenantId: string, customerKey: string): number {
  return (
    createHash('sha256').update(`holdout-v1:${tenantId}:${customerKey}`).digest().readUInt32BE(0) %
    100
  );
}
