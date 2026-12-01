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
