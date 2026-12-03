/** Port for the Shopify calls we make; faked in tests. */
/** Offline access token; expiring tokens carry a rotating refresh token (Shopify, 2026-12+). */
export interface ShopifyTokens {
  accessToken: string;
  scope: string;
  /** seconds; absent = legacy non-expiring token */
  expiresIn?: number;
  refreshToken?: string;
  refreshTokenExpiresIn?: number;
}

/**
 * Token endpoint failure. `reauth`: Shopify refused the grant (401/400): the merchant
 * must reconnect. `transient`: 429/5xx/network: retry later with the SAME refresh token.
 * The message never contains a token.
 */
export class ShopifyTokenError extends Error {
  constructor(
    readonly kind: 'reauth' | 'transient',
    readonly status: number | null,
    detail: string,
  ) {
    super(`shopify token request failed (${kind}${status ? ` ${status}` : ''}): ${detail}`);
  }
}

export interface ShopifyClient {
  exchangeCode(shop: string, code: string): Promise<ShopifyTokens>;
  /** grant_type=refresh_token; returns a NEW access token and a NEW refresh token. */
  refreshToken(shop: string, refreshToken: string): Promise<ShopifyTokens>;
  /** One-time exchange of a legacy non-expiring token (invalidates the old one). */
  migrateToken(shop: string, legacyToken: string): Promise<ShopifyTokens>;
  registerWebhooks(
    shop: string,
    accessToken: string,
    callbackUrl: string,
    topics: string[],
  ): Promise<WebhookTopicResult[]>;
  /** Single-use, once-per-customer percentage code valid until endsAt. */
  createDiscountCode(
    shop: string,
    accessToken: string,
    d: { code: string; percent: number; endsAt: string },
  ): Promise<{ id: string }>;
  /** Billing API one-time app charge (top-up on the Shopify bill). */
  createOneTimeCharge(
    shop: string,
    accessToken: string,
    c: { name: string; amount: string; returnUrl: string; test: boolean },
  ): Promise<{ id: string; confirmationUrl: string }>;
  getOneTimeCharge(
    shop: string,
    accessToken: string,
    id: string,
  ): Promise<{ id: string; status: string }>;
  tagOrder(shop: string, accessToken: string, orderGid: string, tags: string[]): Promise<void>;
}

/** One topic's registration outcome. `error` is Shopify's own text (bounded, token-redacted). */
export interface WebhookTopicResult {
  topic: string;
  ok: boolean;
  error: string | null;
}

/** Shopify error text for storage/logs: tokens redacted, at most ~500 chars. */
export function safeShopifyError(text: string): string {
  const clean = text.replace(/\b(shp(at|ss|ca|pa)_|shpua_)[A-Za-z0-9]+/g, '[redacted]');
  return clean.length > 500 ? `${clean.slice(0, 500)}…` : clean;
}

export const WEBHOOK_TOPICS = [
  'CHECKOUTS_CREATE',
  'CHECKOUTS_UPDATE',
  'ORDERS_CREATE',
  'ORDERS_PAID',
  'ORDERS_UPDATED',
  'APP_UNINSTALLED',
  'REFUNDS_CREATE',
  'APP_PURCHASES_ONE_TIME_UPDATE',
];

interface TokenBody {
  access_token?: string;
  scope?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
}
const toTokens = (b: TokenBody): ShopifyTokens => ({
  accessToken: b.access_token!,
  scope: b.scope ?? '',
  ...(b.expires_in ? { expiresIn: b.expires_in } : {}),
  ...(b.refresh_token ? { refreshToken: b.refresh_token } : {}),
  ...(b.refresh_token_expires_in ? { refreshTokenExpiresIn: b.refresh_token_expires_in } : {}),
});

export class HttpShopifyClient implements ShopifyClient {
  constructor(
    private readonly apiKey: string,
    private readonly apiSecret: string,
    private readonly apiVersion: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async exchangeCode(shop: string, code: string): Promise<ShopifyTokens> {
    const res = await this.fetchFn(`https://${shop}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      // expiring=1: required for apps created on/after 2026-12-01
      body: JSON.stringify({
        client_id: this.apiKey,
        client_secret: this.apiSecret,
        code,
        expiring: '1',
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`token exchange failed: ${res.status}`);
    const body = (await res.json()) as TokenBody;
    if (!body.access_token) throw new Error('token exchange returned no token');
    return toTokens(body);
  }

  async refreshToken(shop: string, refreshToken: string): Promise<ShopifyTokens> {
    return this.tokenForm(shop, { grant_type: 'refresh_token', refresh_token: refreshToken });
  }

  async migrateToken(shop: string, legacyToken: string): Promise<ShopifyTokens> {
    const OFFLINE = 'urn:shopify:params:oauth:token-type:offline-access-token';
    return this.tokenForm(shop, {
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: legacyToken,
      subject_token_type: OFFLINE,
      requested_token_type: OFFLINE,
      expiring: '1',
    });
  }

  private async tokenForm(shop: string, params: Record<string, string>): Promise<ShopifyTokens> {
    let res: Response;
    try {
      res = await this.fetchFn(`https://${shop}/admin/oauth/access_token`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams({
          client_id: this.apiKey,
          client_secret: this.apiSecret,
          ...params,
        }).toString(),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      throw new ShopifyTokenError('transient', null, e instanceof Error ? e.name : 'network');
    }
    if (!res.ok) {
      // only Shopify's short error code is kept: the body could echo the request
      const code = await res
        .json()
        .then((b: unknown) => {
          const er = (b as { error?: unknown } | null)?.error;
          return typeof er === 'string' ? er.slice(0, 60) : '';
        })
        .catch(() => '');
      const kind = res.status === 429 || res.status >= 500 ? 'transient' : 'reauth';
      throw new ShopifyTokenError(kind, res.status, safeShopifyError(code || res.statusText));
    }
    const body = (await res.json()) as TokenBody;
    if (!body.access_token)
      throw new ShopifyTokenError('transient', res.status, 'no token in response');
    return toTokens(body);
  }

  private async graphql<T>(
    shop: string,
    accessToken: string,
    query: string,
    variables: unknown,
  ): Promise<T> {
    const res = await this.fetchFn(`https://${shop}/admin/api/${this.apiVersion}/graphql.json`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shopify-access-token': accessToken },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`shopify graphql failed: ${res.status}`);
    const body = (await res.json()) as { data?: T; errors?: unknown };
    if (body.errors || !body.data) throw new Error('shopify graphql returned errors');
    return body.data;
  }

  async createDiscountCode(
    shop: string,
    accessToken: string,
    d: { code: string; percent: number; endsAt: string },
  ) {
    const mutation = `mutation Create($input: DiscountCodeBasicInput!) {
      discountCodeBasicCreate(basicCodeDiscount: $input) {
        codeDiscountNode { id }
        userErrors { field message }
      }
    }`;
    const input = {
      title: `Cart recovery ${d.code}`,
      code: d.code,
      startsAt: new Date().toISOString(),
      endsAt: d.endsAt,
      usageLimit: 1,
      appliesOncePerCustomer: true,
      customerSelection: { all: true },
      customerGets: { value: { percentage: d.percent / 100 }, items: { all: true } },
    };
    const data = await this.graphql<{
      discountCodeBasicCreate: {
        codeDiscountNode: { id: string } | null;
        userErrors: { message: string }[];
      };
    }>(shop, accessToken, mutation, { input });
    const r = data.discountCodeBasicCreate;
    if (!r.codeDiscountNode)
      throw new Error(`discount create rejected: ${r.userErrors.map((e) => e.message).join('; ')}`);
    return { id: r.codeDiscountNode.id };
  }

  async createOneTimeCharge(
    shop: string,
    accessToken: string,
    c: { name: string; amount: string; returnUrl: string; test: boolean },
  ) {
    const data = await this.graphql<{
      appPurchaseOneTimeCreate: {
        appPurchaseOneTime: { id: string } | null;
        confirmationUrl: string | null;
        userErrors: { message: string }[];
      };
    }>(
      shop,
      accessToken,
      `mutation Charge($name: String!, $price: MoneyInput!, $returnUrl: URL!, $test: Boolean) {
        appPurchaseOneTimeCreate(name: $name, price: $price, returnUrl: $returnUrl, test: $test) {
          appPurchaseOneTime { id } confirmationUrl userErrors { message }
        }
      }`,
      {
        name: c.name,
        price: { amount: c.amount, currencyCode: 'USD' },
        returnUrl: c.returnUrl,
        test: c.test,
      },
    );
    const r = data.appPurchaseOneTimeCreate;
    if (!r.appPurchaseOneTime || !r.confirmationUrl)
      throw new Error(`charge rejected: ${r.userErrors.map((e) => e.message).join('; ')}`);
    return { id: r.appPurchaseOneTime.id, confirmationUrl: r.confirmationUrl };
  }

  async getOneTimeCharge(shop: string, accessToken: string, id: string) {
    const data = await this.graphql<{ node: { id: string; status: string } | null }>(
      shop,
      accessToken,
      `query Charge($id: ID!) { node(id: $id) { ... on AppPurchaseOneTime { id status } } }`,
      { id },
    );
    if (!data.node) throw new Error('charge not found');
    return data.node;
  }

  async tagOrder(shop: string, accessToken: string, orderGid: string, tags: string[]) {
    const data = await this.graphql<{ tagsAdd: { userErrors: { message: string }[] } }>(
      shop,
      accessToken,
      `mutation Tag($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { message } } }`,
      { id: orderGid, tags },
    );
    if (data.tagsAdd.userErrors.length) throw new Error('tagsAdd rejected');
  }

  /** Every topic is tried independently: one failure never stops the others. */
  async registerWebhooks(
    shop: string,
    accessToken: string,
    callbackUrl: string,
    topics: string[],
  ): Promise<WebhookTopicResult[]> {
    const mutation = `mutation Create($topic: WebhookSubscriptionTopic!, $url: URL!) {
      webhookSubscriptionCreate(topic: $topic, webhookSubscription: { callbackUrl: $url, format: JSON }) {
        userErrors { field message }
      }
    }`;
    const results: WebhookTopicResult[] = [];
    for (const topic of topics) {
      results.push(await this.registerOne(shop, accessToken, mutation, topic, callbackUrl));
    }
    return results;
  }

  private async registerOne(
    shop: string,
    accessToken: string,
    mutation: string,
    topic: string,
    url: string,
  ): Promise<WebhookTopicResult> {
    const fail = (error: string) => ({ topic, ok: false, error: safeShopifyError(error) });
    try {
      const res = await this.fetchFn(`https://${shop}/admin/api/${this.apiVersion}/graphql.json`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-shopify-access-token': accessToken },
        body: JSON.stringify({ query: mutation, variables: { topic, url } }),
        signal: AbortSignal.timeout(10_000),
      });
      const text = await res.text().catch(() => '');
      if (!res.ok) return fail(`HTTP ${res.status}: ${text || res.statusText}`);
      const body = JSON.parse(text || '{}') as {
        data?: {
          webhookSubscriptionCreate?: {
            userErrors: { field?: string[] | null; message: string }[];
          };
        };
        errors?: unknown;
      };
      if (body.errors) return fail(`GraphQL errors: ${JSON.stringify(body.errors)}`);
      const errs = body.data?.webhookSubscriptionCreate?.userErrors ?? [];
      // "already taken" = subscription exists (reinstall): fine.
      const real = errs.filter((e) => !/already been taken/i.test(e.message));
      if (real.length)
        return fail(
          real
            .map((e) => (e.field?.length ? `${e.message} (${e.field.join('.')})` : e.message))
            .join('; '),
        );
      return { topic, ok: true, error: null };
    } catch (e) {
      return fail(`Request failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
