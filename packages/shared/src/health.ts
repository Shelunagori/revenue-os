import { z } from 'zod';

export const HealthResponse = z.object({
  status: z.enum(['ok', 'degraded']),
  db: z.enum(['ok', 'down']),
  version: z.string(),
  uptimeSec: z.number(),
});
export type HealthResponse = z.infer<typeof HealthResponse>;
