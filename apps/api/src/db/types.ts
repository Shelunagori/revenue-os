import type { ColumnType, Generated } from 'kysely';

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;

export interface TenantsTable {
  id: string;
  name: string;
  slug: string;
  timezone: ColumnType<string, string | undefined, string>;
  created_at: Timestamp;
}

export interface UsersTable {
  id: string;
  tenant_id: string | null;
  email: string;
  password_hash: string;
  role: 'owner' | 'admin' | 'agent' | 'platform_admin';
  created_at: Timestamp;
}

export interface RefreshTokensTable {
  id: string;
  user_id: string;
  tenant_id: string | null;
  family_id: string;
  parent_id: string | null;
  token_hash: Buffer;
  expires_at: Timestamp;
  used_at: Timestamp | null;
  revoked_at: Timestamp | null;
  ip: string | null;
  user_agent: string | null;
  created_at: Timestamp;
}

export interface AuditLogTable {
  id: Generated<string>;
  tenant_id: string | null;
  actor_user_id: string | null;
  action: string;
  target: string | null;
  ip: string | null;
  user_agent: string | null;
  meta: ColumnType<unknown, string | undefined, string>;
  created_at: Timestamp;
}

export interface Database {
  tenants: TenantsTable;
  users: UsersTable;
  refresh_tokens: RefreshTokensTable;
  audit_log: AuditLogTable;
}
