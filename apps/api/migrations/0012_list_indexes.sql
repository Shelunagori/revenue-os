-- Up Migration

-- Server-side lists (UI redesign): keyset order is always (sort value, id) inside one tenant.
-- RLS is unchanged; every index leads with tenant_id or a journey id already scoped by RLS.
CREATE INDEX recovery_journeys_tenant_started_id_idx ON recovery_journeys (tenant_id, started_at DESC, id DESC);
CREATE INDEX webhook_events_tenant_received_id_idx ON webhook_events (tenant_id, received_at DESC, id DESC);
CREATE INDEX webhook_events_tenant_failed_idx ON webhook_events (tenant_id, received_at DESC) WHERE status = 'failed';
CREATE INDEX journal_entries_tenant_created_idx ON journal_entries (tenant_id, created_at, id);
CREATE INDEX credits_tenant_created_idx ON credits (tenant_id, created_at DESC, id DESC);
CREATE INDEX inbound_messages_journey_idx ON inbound_messages (journey_id, received_at);
CREATE INDEX journey_events_tenant_feed_idx ON journey_events (tenant_id, created_at DESC, id DESC)
  WHERE type IN ('recovered', 'link_clicked', 'human_requested', 'opted_out', 'reply_received');

-- Down Migration

DROP INDEX IF EXISTS journey_events_tenant_feed_idx, inbound_messages_journey_idx, credits_tenant_created_idx,
  journal_entries_tenant_created_idx, webhook_events_tenant_failed_idx, webhook_events_tenant_received_id_idx,
  recovery_journeys_tenant_started_id_idx;
