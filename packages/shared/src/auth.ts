import { z } from 'zod';

export const Role = z.enum(['owner', 'admin', 'agent', 'platform_admin']);
export type Role = z.infer<typeof Role>;

const Email = z.string().trim().toLowerCase().email().max(254);
// Upper bound protects argon2 from very large inputs.
const Password = z.string().min(10).max(128);

export const RegisterBody = z
  .object({
    tenantName: z.string().trim().min(2).max(120),
    email: Email,
    password: Password,
  })
  .strict();
export type RegisterBody = z.infer<typeof RegisterBody>;

export const LoginBody = z.object({ email: Email, password: z.string().min(1).max(128) }).strict();
export type LoginBody = z.infer<typeof LoginBody>;

export const PublicUser = z.object({
  id: z.string().uuid(),
  email: z.string(),
  role: Role,
  tenantId: z.string().uuid().nullable(),
  /** One-click demo accounts: read-mostly, destructive settings disabled. */
  isDemo: z.boolean().optional(),
});
export type PublicUser = z.infer<typeof PublicUser>;

export const PublicTenant = z.object({
  id: z.string().uuid(),
  name: z.string(),
  slug: z.string(),
  timezone: z.string(),
});
export type PublicTenant = z.infer<typeof PublicTenant>;

export const AuthResponse = z.object({ accessToken: z.string(), user: PublicUser });
export type AuthResponse = z.infer<typeof AuthResponse>;

export const RefreshResponse = z.object({ accessToken: z.string() });
export type RefreshResponse = z.infer<typeof RefreshResponse>;

export const MeResponse = z.object({ user: PublicUser, tenant: PublicTenant.nullable() });
export type MeResponse = z.infer<typeof MeResponse>;

export const DemoLoginBody = z.object({ as: z.enum(['merchant', 'operator']) }).strict();
