import type { ColumnType, Generated } from 'kysely';

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;

export interface TenantsTable {
  id: string;
  name: string;
  slug: string;
  timezone: ColumnType<string, string | undefined, string>;
  is_demo: ColumnType<boolean, boolean | undefined, boolean>;
  seed_meta: ColumnType<unknown, string | null | undefined, string | null>;
  created_at: Timestamp;
}

export interface UsersTable {
  id: string;
  tenant_id: string | null;
  email: string;
  password_hash: string;
  role: 'owner' | 'admin' | 'agent' | 'platform_admin';
  is_demo: ColumnType<boolean, boolean | undefined, boolean>;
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
  webhook_topics: ColumnType<unknown, string | undefined, string>;
  refresh_token_enc: string | null;
  access_token_expires_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  refresh_token_expires_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  needs_reauth: ColumnType<boolean, boolean | undefined, boolean>;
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

export interface TenantSettingsTable {
  tenant_id: string;
  simulated_mode: ColumnType<boolean, boolean | undefined, boolean>;
  sms1_delay_min: ColumnType<number, number | undefined, number>;
  voice_delay_min: ColumnType<number, number | undefined, number>;
  sms2_delay_min: ColumnType<number, number | undefined, number>;
  journey_ttl_min: ColumnType<number, number | undefined, number>;
  discount_percent: ColumnType<number, number | undefined, number>;
  holdout_percent: ColumnType<number, number | undefined, number>;
  human_threshold_minor: ColumnType<string, number | string | undefined, number | string>;
  fee_bps: ColumnType<number, number | undefined, number>;
  billing_currency: ColumnType<string, string | undefined, string>;
  updated_at: Timestamp;
}

export interface ConsentEventsTable {
  id: Generated<string>;
  tenant_id: string;
  phone_e164: string;
  channel: 'sms' | 'voice';
  action: 'granted' | 'revoked';
  source: string;
  evidence: ColumnType<unknown, string | undefined, string>;
  occurred_at: Timestamp;
  recorded_at: Timestamp;
}

export type JourneyStatus =
  'scheduled' | 'active' | 'holdout' | 'recovered' | 'expired' | 'opted_out' | 'cancelled';
export type JourneyStep = 'start' | 'sms1' | 'voice' | 'sms2' | 'expire';

export interface RecoveryJourneysTable {
  id: Generated<string>;
  tenant_id: string;
  checkout_id: string;
  status: ColumnType<JourneyStatus, JourneyStatus | undefined, JourneyStatus>;
  is_holdout: boolean;
  holdout_bucket: number;
  next_step: JourneyStep | null;
  next_step_at: Timestamp | null;
  started_at: Timestamp;
  expires_at: Timestamp;
  human_requested: ColumnType<boolean, boolean | undefined, boolean>;
  recovered_order_id: string | null;
  ended_at: Timestamp | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface JourneyEventsTable {
  id: Generated<string>;
  tenant_id: string;
  journey_id: string;
  type: string;
  detail: ColumnType<unknown, string | undefined, string>;
  created_at: Timestamp;
}

export interface OutboundMessagesTable {
  id: Generated<string>;
  tenant_id: string;
  journey_id: string | null;
  step: string;
  channel: ColumnType<'sms', 'sms' | undefined, 'sms'>;
  to_e164: string;
  body: string;
  provider: 'simulated' | 'twilio';
  provider_message_id: string | null;
  status: ColumnType<
    'queued' | 'sending' | 'sent' | 'delivered' | 'failed' | 'cancelled',
    string | undefined,
    string
  >;
  error: string | null;
  send_after: Timestamp | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface InboundMessagesTable {
  id: Generated<string>;
  tenant_id: string;
  journey_id: string | null;
  provider: 'simulated' | 'twilio';
  provider_message_id: string;
  from_e164: string;
  body: string;
  intent: 'opt_out' | 'opt_in' | 'help' | 'human' | 'other';
  received_at: Timestamp;
}

export interface CallTasksTable {
  id: Generated<string>;
  tenant_id: string;
  journey_id: string;
  target: ColumnType<'ai' | 'human', 'ai' | 'human', 'ai' | 'human'>;
  reason: string;
  to_e164: string;
  status: ColumnType<'pending' | 'in_progress' | 'done' | 'cancelled', string | undefined, string>;
  not_before: Timestamp;
  not_after: Timestamp;
  assigned_user_id: ColumnType<string | null, string | null | undefined, string | null>;
  claimed_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  outcome: ColumnType<string | null, string | null | undefined, string | null>;
  notes: ColumnType<string | null, string | null | undefined, string | null>;
  attempts: ColumnType<number, number | undefined, number>;
  completed_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface DiscountCodesTable {
  id: Generated<string>;
  tenant_id: string;
  journey_id: string;
  code: string;
  percent: number;
  provider: 'local' | 'shopify';
  provider_ref: string | null;
  status: ColumnType<'issued' | 'redeemed' | 'expired', string | undefined, string>;
  expires_at: Timestamp;
  redeemed_order_id: string | null;
  created_at: Timestamp;
}

export interface CheckoutsTable {
  id: Generated<string>;
  tenant_id: string;
  source: 'shopify' | 'generic';
  external_id: string;
  customer_id: string | null;
  status: 'open' | 'abandoned' | 'payment_declined' | 'completed';
  email: string | null;
  phone_e164: string | null;
  country_code: string | null;
  province_code: string | null;
  currency: string | null;
  total_minor: string | null;
  line_items: unknown;
  recovery_url: string | null;
  display_name: ColumnType<string | null, string | null | undefined, string | null>;
  source_created_at: Timestamp | null;
  created_at: Timestamp;
}

export interface CustomersTable {
  id: Generated<string>;
  tenant_id: string;
  source: 'shopify' | 'generic';
  external_id: string;
  email: string | null;
  phone_e164: string | null;
  first_name: string | null;
}

export interface ConsentAttestationsTable {
  id: Generated<string>;
  tenant_id: string;
  kind: 'voice_calls_incl_ai';
  action: 'attested' | 'withdrawn';
  statement_version: string;
  statement: string;
  actor_user_id: string;
  ip: string | null;
  user_agent: string | null;
  created_at: Timestamp;
}

export interface SuppressionListTable {
  tenant_id: string;
  phone_hash: Buffer;
  reason: 'opted_out';
  suppressed_at: Timestamp;
}

export interface CallsTable {
  id: Generated<string>;
  tenant_id: string;
  call_task_id: string;
  journey_id: string;
  mode: 'ai' | 'human_bridge';
  provider: 'simulated' | 'twilio';
  provider_call_sid: string | null;
  to_e164: string;
  agent_user_id: ColumnType<string | null, string | null | undefined, string | null>;
  status: ColumnType<
    | 'dialing'
    | 'ringing'
    | 'in_progress'
    | 'completed'
    | 'no_answer'
    | 'busy'
    | 'failed'
    | 'voicemail'
    | 'cancelled',
    string | undefined,
    string
  >;
  answered_by: ColumnType<string | null, string | null | undefined, string | null>;
  outcome: ColumnType<string | null, string | null | undefined, string | null>;
  turns: ColumnType<number, number | undefined, number>;
  answered_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  ended_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface CallTurnsTable {
  id: Generated<string>;
  tenant_id: string;
  call_id: string;
  seq: number;
  speaker: 'agent' | 'customer' | 'system';
  text: string;
  created_at: Timestamp;
  expires_at: Timestamp;
}

export interface LedgerAccountsTable {
  id: Generated<string>;
  tenant_id: string;
  kind: 'merchant_wallet' | 'platform_revenue' | 'topup_clearing';
  currency: string;
  balance_minor: ColumnType<string, never, never>;
  created_at: Timestamp;
}

export interface JournalEntriesTable {
  id: Generated<string>;
  tenant_id: string;
  kind: 'topup' | 'fee' | 'fee_reversal';
  idempotency_key: string;
  description: string;
  order_id: string | null;
  fx: ColumnType<unknown, string | null | undefined, never>;
  actor_user_id: string | null;
  created_at: Timestamp;
}

export interface JournalPostingsTable {
  id: Generated<string>;
  entry_id: string;
  tenant_id: string;
  account_id: string;
  amount_minor: ColumnType<string, number | string, never>;
  currency: string;
}

export interface FxRatesTable {
  currency: string;
  rate_date: ColumnType<string, string, string>;
  per_eur: ColumnType<string, number | string, number | string>;
  fetched_at: Timestamp;
}

export interface TrackedLinksTable {
  token: string;
  tenant_id: string;
  journey_id: string;
  step: string;
  target_url: string;
  created_at: Timestamp;
}

export interface LinkClicksTable {
  id: Generated<string>;
  tenant_id: string;
  token: string;
  journey_id: string;
  is_bot: boolean;
  clicked_at: Timestamp;
}

export interface CreditsTable {
  id: Generated<string>;
  tenant_id: string;
  order_id: string;
  journey_id: string;
  status: ColumnType<'pending' | 'credited' | 'not_credited', string | undefined, string>;
  reasons: ColumnType<string[], string[] | undefined, string[]>;
  fee_bps: number | null;
  order_amount_minor: ColumnType<string | null, number | null | undefined, number | null>;
  order_currency: string | null;
  fee_minor: ColumnType<string | null, number | null | undefined, number | null>;
  fee_currency: string | null;
  order_amount_billing_minor: ColumnType<string | null, number | null | undefined, number | null>;
  reversed_fee_minor: ColumnType<string, number | undefined, number>;
  fee_entry_id: string | null;
  shopify_tagged_at: Timestamp | null;
  evaluated_at: Timestamp | null;
  created_at: Timestamp;
}

export interface RefundsTable {
  id: Generated<string>;
  tenant_id: string;
  order_id: string;
  source: 'shopify' | 'generic';
  external_id: string;
  amount_minor: ColumnType<string, number, never>;
  currency: string;
  refunded_at: Timestamp;
  reversal_entry_id: string | null;
  reversed_fee_minor: ColumnType<string, number | undefined, never>;
  outcome: string;
  created_at: Timestamp;
}

export interface TopupsTable {
  id: Generated<string>;
  tenant_id: string;
  provider: 'shopify' | 'simulated';
  amount_minor: ColumnType<string, number, never>;
  currency: string;
  status: ColumnType<'pending' | 'active' | 'declined' | 'expired', string | undefined, string>;
  provider_ref: string | null;
  test: ColumnType<boolean, boolean | undefined, boolean>;
  entry_id: string | null;
  created_by: string | null;
  created_at: Timestamp;
  confirmed_at: Timestamp | null;
}

export interface OrdersTable {
  id: Generated<string>;
  tenant_id: string;
  source: 'shopify' | 'generic';
  external_id: string;
  checkout_external_id: string | null;
  currency: string;
  total_minor: string;
  discount_codes: string[];
  source_created_at: Timestamp | null;
  source_updated_at: Timestamp;
  created_at: Timestamp;
}

export interface Database {
  orders: OrdersTable;
  ledger_accounts: LedgerAccountsTable;
  journal_entries: JournalEntriesTable;
  journal_postings: JournalPostingsTable;
  fx_rates: FxRatesTable;
  tracked_links: TrackedLinksTable;
  link_clicks: LinkClicksTable;
  credits: CreditsTable;
  refunds: RefundsTable;
  topups: TopupsTable;
  calls: CallsTable;
  call_turns: CallTurnsTable;
  consent_attestations: ConsentAttestationsTable;
  suppression_list: SuppressionListTable;
  customers: CustomersTable;
  tenant_settings: TenantSettingsTable;
  consent_events: ConsentEventsTable;
  recovery_journeys: RecoveryJourneysTable;
  journey_events: JourneyEventsTable;
  outbound_messages: OutboundMessagesTable;
  inbound_messages: InboundMessagesTable;
  call_tasks: CallTasksTable;
  discount_codes: DiscountCodesTable;
  checkouts: CheckoutsTable;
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
