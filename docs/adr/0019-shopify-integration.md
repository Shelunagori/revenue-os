# ADR-0019: Shopify integration (OAuth install, app-level webhook HMAC, privacy topics)

- Status: Accepted (Phase 2, user decisions)

## OAuth (authorization code grant, offline token)

1. Logged-in owner or admin calls `POST /api/v1/integrations/shopify/install {shop}`. We store a one-time `state` nonce bound to tenant, user and shop (10 min), and set it in an `HttpOnly; Secure; SameSite=Lax` cookie. Lax because the callback is a top-level redirect _from_ Shopify. The response is the authorize URL, and the browser navigates to it.
2. Shopify redirects to `APP_URL/api/v1/integrations/shopify/callback` (through the Next proxy, so the cookie is first-party). We check, in order:
   - the query HMAC (hex, sorted params, app secret, constant-time),
   - shop domain format,
   - cookie == state,
   - atomic single-use consume of the state (unexpired, same shop),
   - code exchange,
   - granted scopes ⊇ required scopes.
3. Store the shop with the **encrypted** offline token (ADR-0018). A shop already owned by another tenant is rejected (`shop_taken`), enforced by the unique domain plus RLS on the upsert.
4. Register webhooks through the GraphQL Admin API (`webhookSubscriptionCreate`): checkouts create/update, orders create/paid/updated, app/uninstalled. If that fails, the install still succeeds with `webhooks_registered=false` (retry is in pending.md).
5. Every failure redirects to `/dashboard?shopify=error&reason=<code>` and is logged. Success is audited (`shopify.installed`).

## Webhook authenticity

All Shopify webhooks are signed with the **app's client secret** (one per app, not per shop): `X-Shopify-Hmac-Sha256 = base64(HMAC-SHA256(secret, raw body))`. We verify over the raw bytes before parsing and return 401 on failure (Shopify's review checks this). The tenant is resolved from `X-Shopify-Shop-Domain` through a narrow `SECURITY DEFINER` lookup. Unknown shops, and non-privacy topics from uninstalled shops, get a 200 and are dropped so Shopify stops retrying.

## Mandatory privacy webhooks

`customers/data_request`, `customers/redact`, `shop/redact` are declared in `apps/api/shopify.app.toml` (they cannot be registered via the API). They are accepted even after uninstall (shop/redact arrives about 48 h later). Handling is in ADR-0018.

## Not done (pending.md)

- Install started _from_ the Shopify admin / App Store (no tenant yet), which needs an embedded app and session-token exchange.
- Expiring offline tokens with refresh.
