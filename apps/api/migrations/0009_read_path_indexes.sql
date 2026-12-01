-- Up Migration

-- Found by the k6 dashboard read mix (p95 1.2 s): joins on credits/calls/refunds
-- had no supporting index and degraded into nested-loop scans at seed scale.
CREATE INDEX credits_journey_idx ON credits (journey_id);
CREATE INDEX credits_tenant_status_eval_idx ON credits (tenant_id, status, evaluated_at DESC);
CREATE INDEX calls_journey_idx ON calls (journey_id);
CREATE INDEX refunds_order_idx ON refunds (order_id);
CREATE INDEX recovery_journeys_tenant_started_idx ON recovery_journeys (tenant_id, started_at);
CREATE INDEX discount_codes_journey_redeemed_idx ON discount_codes (journey_id, redeemed_order_id);
CREATE INDEX journal_entries_tenant_kind_idx ON journal_entries (tenant_id, kind);

-- Down Migration

DROP INDEX IF EXISTS journal_entries_tenant_kind_idx, discount_codes_journey_redeemed_idx, recovery_journeys_tenant_started_idx,
  refunds_order_idx, calls_journey_idx, credits_tenant_status_eval_idx, credits_journey_idx;
