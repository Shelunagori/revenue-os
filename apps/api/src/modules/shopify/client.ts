/** Port for the two Shopify calls we make; faked in tests. */
export interface ShopifyClient {
  exchangeCode(shop: string, code: string): Promise<{ accessToken: string; scope: string }>;
  registerWebhooks(
    shop: string,
    accessToken: string,
    callbackUrl: string,
    topics: string[],
  ): Promise<void>;
}

export const WEBHOOK_TOPICS = [
  'CHECKOUTS_CREATE',
  'CHECKOUTS_UPDATE',
  'ORDERS_CREATE',
  'ORDERS_PAID',
  'ORDERS_UPDATED',
  'APP_UNINSTALLED',
];

export class HttpShopifyClient implements ShopifyClient {
  constructor(
    private readonly apiKey: string,
    private readonly apiSecret: string,
    private readonly apiVersion: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async exchangeCode(shop: string, code: string) {
    const res = await this.fetchFn(`https://${shop}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ client_id: this.apiKey, client_secret: this.apiSecret, code }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`token exchange failed: ${res.status}`);
    const body = (await res.json()) as { access_token?: string; scope?: string };
    if (!body.access_token) throw new Error('token exchange returned no token');
    return { accessToken: body.access_token, scope: body.scope ?? '' };
  }

  async registerWebhooks(shop: string, accessToken: string, callbackUrl: string, topics: string[]) {
    const mutation = `mutation Create($topic: WebhookSubscriptionTopic!, $url: URL!) {
      webhookSubscriptionCreate(topic: $topic, webhookSubscription: { callbackUrl: $url, format: JSON }) {
        userErrors { field message }
      }
    }`;
    for (const topic of topics) {
      const res = await this.fetchFn(`https://${shop}/admin/api/${this.apiVersion}/graphql.json`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-shopify-access-token': accessToken },
        body: JSON.stringify({ query: mutation, variables: { topic, url: callbackUrl } }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`webhook registration ${topic} failed: ${res.status}`);
      const body = (await res.json()) as {
        data?: { webhookSubscriptionCreate?: { userErrors: { message: string }[] } };
        errors?: unknown;
      };
      const errs = body.data?.webhookSubscriptionCreate?.userErrors ?? [];
      // "already taken" = subscription exists (reinstall): fine.
      const real = errs.filter((e) => !/already been taken/i.test(e.message));
      if (body.errors || real.length) throw new Error(`webhook registration ${topic} rejected`);
    }
  }
}
