# ADR-0021: Journey engine: ticker + row lock + outbox (at-most-once)

- Status: Accepted (Phase 3)

## Flow (defaults per tenant, user decision 3)

`t0` = checkout created → **+30 min SMS 1** (cart link) → **+2 h call** (voice consent only; AI, or a human, see below) → **+24 h SMS 2** (single-use 10% code) → **+72 h expire** (the attribution window).
An order at any point ends it: `recovered` if contact had started (or holdout), `cancelled` if the customer bought before step 1. Pending calls and queued SMS are cancelled.

## Scheduling: one ticker, not N delayed jobs

Each journey carries `next_step` + `next_step_at`. A pg-boss cron runs `journey.tick` every minute. It calls a narrow definer function, `journeys_due(now)`, and enqueues `journey.advance` (singleton per journey). The advance locks the row (`FOR UPDATE`), runs every step that is due, and moves `next_step_at`.

- Crash-safe: nothing is "in flight" except the row itself.
- Testable: every function takes `now`. Tests drive a fixed clock (2026-12-01 10:00Z scenario).
- Catch-up after an outage runs **one step at a time** with a **30 min minimum gap**, so a late tick never fires SMS and a call at once (tested).

## Sending: outbox, at most once

A step inserts `outbound_messages` (UNIQUE `(journey_id, step)`, so a step can never send twice, tested under concurrency) and commits. `message.send` then:

1. locks the row and re-checks: journey still active, SMS consent, quiet hours;
2. registers the Shopify discount if needed (a failure throws, the queue retries, and no SMS goes out without its code);
3. claims `queued → sending`, calls the provider **outside** the transaction, and records `sent/delivered/failed`.
   A crash after the claim leaves `sending`, and the message is never resent. For marketing SMS, a lost message is better than a duplicate.

## Quiet hours: 09:00–21:00 customer local time

Candidate zones come from the **phone number's country** (where it rings). The address state narrows US/CA/AU when it agrees with that country. Zones with identical offsets are merged. With several zones, contact is allowed only when **every** zone is inside 09–21 (the intersection). An unknown zone means no contact. DST is handled by Intl. A step outside the window is deferred to the next opening. A send job that wakes up outside the window **reschedules** the message (`send_after` = next opening) while the 72 h journey window is still open, and the minute ticker picks it up (`messages_due`), so no job has to survive. It is cancelled (`window_closed`) only if the next opening is past the journey expiry.

## Holdout (user decision 2)

`bucket = sha256(tenant, customer) mod 100`, where the customer is the platform's id (`source:external_id`), falling back to phone, then email, then checkout. If `bucket < holdout_percent` (default 10), the journey is a holdout: **no messages or calls**, but it is tracked to `recovered` or `expired` for incremental attribution (Phase 5). The bucket is stored on the journey.

## Human routing (user decision 4)

At the call step, the target is `human` if the customer asked for a person (inbound intent), or if the cart total ≥ the tenant's `human_threshold_minor` (compared in the cart currency). Otherwise it's `ai`. A later "talk to a person" retargets a pending AI call. Calls are `call_tasks` with a quiet-hours window (`not_before`/`not_after`). Phase 4 executes them.

## Discount codes

`BACK{pct}-XXXXXX` (no ambiguous characters), unique per tenant, one per journey, expiring with the journey. Shopify merchants get a real `discountCodeBasicCreate` (usageLimit 1, once per customer, so it needs the **`write_discounts`** scope). Generic merchants get a local code. Orders carrying the code mark it `redeemed`.
