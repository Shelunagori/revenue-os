# ADR-0029: Credit rules, Shopify-bill top-ups, refunds, FX

- Status: Accepted (Phase 5, user decisions mirroring iSellForYou)

## When an order is credited (and billed)

Only if the order is **within the journey's 72 h window** and at least one of these happened **before the order**:

1. **Tracked recovery link clicked.** Every SMS link is `<base>/r/<12-char token>` → 302 to the store's recovery URL.
   - **Link-preview fetchers never count:** iMessage/WhatsApp/Slack/Telegram/Discord/LinkedIn/Facebook bots, curl/headless browsers, empty user agents and HEAD requests. They are stored with `is_bot = true`, as evidence, but excluded.
2. **Our discount code redeemed** by that order (Shopify `discount_codes`, generic `sale.discount_code`). An order that carries our code but isn't linked to the checkout still completes the journey.
3. **Answered call** (`answered_by = human`, not a machine) before the order.

"SMS delivered" alone is **not** enough. **Holdout journeys never get a credit row.** The order → journey link is set during ingestion. Evaluation runs on the minute ticker (`credits_due`), so the FX lookup and the Shopify calls never run inside the webhook transaction.

**Fee** = `fee_bps` (default **1500 = 15%**, per tenant, owner-only setting, audited) of the order converted to the billing currency, rounded half-up with integer math. The credit row stores the reasons, order amount and currency, fee and the bps in effect at the time.

**Merchant verification:** credited Shopify orders get the tag **`revenue-os`** (`tagsAdd`, which needs the **`write_orders`** scope). Failed tags are retried by the ticker (`credits_to_tag`).

## FX

ECB daily reference rates (free, EUR base), fetched on worker boot and on working days at 15:30 UTC, stored in `fx_rates`. Conversion uses the **latest rate on or before the order date** (ECB skips weekends). The cross rate, both per-EUR rates, the rate date and the amounts are **stored on the journal entry** (`fx`). If a rate is missing, the credit stays `pending` until one arrives. It is never guessed.

## Top-ups (no Stripe)

- **Shopify merchants:** Billing API `appPurchaseOneTimeCreate` for **$50 / $100 / $250 / $500** with `test: true` (`SHOPIFY_BILLING_TEST`; test charges are free on dev stores). The merchant approves on the Shopify bill.
  - Confirmation path 1: the **return URL**, which never trusts its own query string and asks Shopify for the charge status.
  - Confirmation path 2: the signed **`app_purchases_one_time/update` webhook**.
  - Both are idempotent (`topup:<id>`), so exactly one credit.
- **Generic merchants (or simulated mode):** a simulated top-up, audited. Live Shopify merchants can't use it.

## Empty wallet

Balance ≤ 0 → **no new contact**: journey contact steps and the dialer re-check every 15 min, with one `paused_wallet_empty` event per pause. Fees for journeys contacted earlier are still charged, even into negative (**debt**). The next top-up pays it off first; the dashboard shows the debt.

## Refunds

Shopify `refunds/create` (successful refund transactions) and generic `refund` events. If the refund is **≤ 30 days** after the order: reverse `floor(fee × refund / order)`, capped at what's left. The refund amount is converted to the order currency first if needed. Partial refunds add up and can never reverse more than was charged. Idempotent per refund id. Outcomes are recorded: `reversed | outside_window | not_credited | nothing_left`.
