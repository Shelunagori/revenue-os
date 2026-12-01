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

export interface ShopifyShopsTable {
  id: Generated<string>;
  tenant_id: string;
  shop_domain: string;
  access_token_enc: string | null;
  scopes: ColumnType<string, string | undefined, string>;
  webhooks_registered: ColumnType<boolean, boolean | undefined, boolean>;
  installed_at: Timestamp;
  uninstalled_at: Timestamp | null;
  updated_at: Timestamp;
}

export interface ShopifyOAuthStatesTable {
  nonce: string;
  tenant_id: string;
  user_id: string;
  shop_domain: string;
  expires_at: Timestamp;
  used_at: Timestamp | null;
  created_at: Timestamp;
}

export interface WebhookKeysTable {
  id: string;
  tenant_id: string;
  label: ColumnType<string, string | undefined, string>;
  secret_enc: string;
  created_by: string | null;
  created_at: Timestamp;
  revoked_at: Timestamp | null;
}

export interface WebhookEventsTable {
  id: Generated<string>;
  tenant_id: string;
  source: 'shopify' | 'generic';
  topic: string;
  external_id: string;
  occurred_at: Timestamp | null;
  payload: ColumnType<unknown, string, string>;
  status: ColumnType<'pending' | 'processed' | 'ignored' | 'failed', string | undefined, string>;
  attempts: ColumnType<number, number | undefined, number>;
  last_error: string | null;
  received_at: Timestamp;
  processed_at: Timestamp | null;
}

export interface PrivacyRequestsTable {
  id: Generated<string>;
  tenant_id: string;
  kind: 'customer_data_request' | 'customer_redact' | 'shop_redact';
  source: ColumnType<string, string | undefined, string>;
  subject: ColumnType<unknown, string | undefined, string>;
  status: ColumnType<'pending' | 'completed', string | undefined, string>;
  result: ColumnType<unknown, string | undefined, string>;
  created_at: Timestamp;
  completed_at: Timestamp | null;
}

export interface Database {
  shopify_shops: ShopifyShopsTable;
  shopify_oauth_states: ShopifyOAuthStatesTable;
  webhook_keys: WebhookKeysTable;
  webhook_events: WebhookEventsTable;
  privacy_requests: PrivacyRequestsTable;
  tenants: TenantsTable;
  users: UsersTable;
  refresh_tokens: RefreshTokensTable;
  audit_log: AuditLogTable;
}
