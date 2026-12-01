# Generic webhook (non-Shopify stores)

Send cart-recovery signals from any platform (WooCommerce, Magento, custom checkout).

## Get a key

Dashboard → _Generic webhook keys_ → **Create webhook key**. You get a `keyId` (`whk_…`) and a `secret` (`whsec_…`). The secret is shown **once**.

## Request

```
POST https://<api>/webhooks/generic
Content-Type: application/json
X-RevOS-Key-Id: whk_...
X-RevOS-Timestamp: 1764583200                      # unix seconds, ±5 min accepted
X-RevOS-Signature: v1=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>
```

Responses: `202 {"status":"accepted"}`, `200 {"status":"duplicate"}` (same `id` seen before), `400` (schema error, with details), `401` (bad or stale signature, unknown or revoked key).

## Events

Money is **integer minor units** (`4999` = 49.99 EUR) with an uppercase ISO 4217 currency. `id` is your idempotency key. `occurred_at` orders events: an older event never overwrites a newer one. Unknown fields are rejected.

```json
{
  "id": "evt_8f2c",
  "type": "abandoned_checkout",
  "occurred_at": "2026-12-01T10:00:00Z",
  "data": {
    "checkout_id": "chk_123",
    "customer": {
      "id": "cus_9",
      "email": "max@example.com",
      "phone": "+4915112345678",
      "first_name": "Max",
      "country_code": "DE"
    },
    "currency": "EUR",
    "amount_minor": 4999,
    "items": [{ "title": "Bag", "quantity": 1, "unit_price_minor": 4999, "sku": "BAG-1" }],
    "recovery_url": "https://shop.example/cart/recover/abc"
  }
}
```

| type                 | required `data` fields                                                               | effect                                                  |
| -------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| `abandoned_checkout` | `checkout_id, customer, currency, amount_minor` (+ `items`, `recovery_url`)          | checkout → `abandoned`                                  |
| `declined_payment`   | `checkout_id, customer, currency, amount_minor` (+ `decline_reason`, `recovery_url`) | checkout → `payment_declined`                           |
| `sale`               | `order_id, customer, currency, amount_minor` (+ `checkout_id`)                       | order created; linked checkout → `completed` (terminal) |

`customer` needs at least `email` or `phone`. Phones are normalized to E.164 (use `country_code` for local formats).

## Signing example (Node)

```js
const ts = Math.floor(Date.now() / 1000);
const body = JSON.stringify(event);
const sig = 'v1=' + crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
```
