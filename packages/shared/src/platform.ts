import { z } from 'zod';

export const PlatformTenantSummary = z.object({
  id: z.string().uuid(),
  name: z.string(),
  slug: z.string(),
  userCount: z.number().int(),
  createdAt: z.string(),
});
export const PlatformTenantsResponse = z.object({ tenants: z.array(PlatformTenantSummary) });
export type PlatformTenantsResponse = z.infer<typeof PlatformTenantsResponse>;

// Every cross-tenant read must state why; stored in the audit log.
export const PlatformAccessQuery = z.object({ reason: z.string().trim().min(5).max(200) }).strict();

/* ---------------------------- operator console ---------------------------- */
import { ListQuery, page } from './lists.js';
export const OperatorReason = z.string().trim().min(5).max(200);
export const MerchantsQuery = ListQuery({
  sort: ['revenue', 'name', 'journeys', 'recovered', 'wallet'] as const,
  filters: {
    reason: OperatorReason,
    days: z.coerce.number().int().min(1).max(365).default(30),
  },
});
export const MerchantRow = z.object({
  tenantId: z.string().uuid(),
  name: z.string(),
  isDemo: z.boolean(),
  journeys: z.number().int(),
  contacted: z.number().int(),
  recovered: z.number().int(),
  treatedRate: z.number().nullable(),
  holdoutRate: z.number().nullable(),
  recoveredRevenueMinor: z.number().int(),
  feesMinor: z.number().int(),
  walletMinor: z.number().int(),
  currency: z.string(),
});
export type MerchantRow = z.infer<typeof MerchantRow>;
export const MerchantsResponse = page(MerchantRow).extend({
  days: z.number().int(),
  totals: z.object({
    merchants: z.number().int(),
    journeys: z.number().int(),
    recovered: z.number().int(),
    recoveredRevenueMinor: z.number().int(),
    feesMinor: z.number().int(),
    currency: z.string(),
  }),
});
export type MerchantsResponse = z.infer<typeof MerchantsResponse>;
