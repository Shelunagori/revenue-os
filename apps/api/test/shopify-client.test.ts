import { describe, expect, it } from 'vitest';
import { HttpShopifyClient, WEBHOOK_TOPICS } from '../src/modules/shopify/client.js';

type Call = { url: string; init: RequestInit };
function fakeFetch(responses: (Response | Error)[]) {
  const calls: Call[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses.shift();
    if (!r) throw new Error('no more responses');
    if (r instanceof Error) throw r;
    return r;
  }) as unknown as typeof fetch;
  return { fn, calls };
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('HttpShopifyClient (contract)', () => {
  it('exchanges the code at /admin/oauth/access_token with app credentials', async () => {
    const f = fakeFetch([json({ access_token: 'shpat_1', scope: 'read_orders,read_customers' })]);
    const c = new HttpShopifyClient('key', 'secret', '2026-10', f.fn);
    expect(await c.exchangeCode('a.myshopify.com', 'code1')).toEqual({
      accessToken: 'shpat_1',
      scope: 'read_orders,read_customers',
    });
    expect(f.calls[0]!.url).toBe('https://a.myshopify.com/admin/oauth/access_token');
    expect(JSON.parse(String(f.calls[0]!.init.body))).toEqual({
      client_id: 'key',
      client_secret: 'secret',
      code: 'code1',
    });
  });

  it('throws on a non-2xx or a response without token', async () => {
    await expect(
      new HttpShopifyClient('k', 's', 'v', fakeFetch([json({}, 400)]).fn).exchangeCode(
        'a.myshopify.com',
        'x',
      ),
    ).rejects.toThrow(/400/);
    await expect(
      new HttpShopifyClient('k', 's', 'v', fakeFetch([json({})]).fn).exchangeCode(
        'a.myshopify.com',
        'x',
      ),
    ).rejects.toThrow(/no token/);
  });

  it('registers each topic via GraphQL with the access token header', async () => {
    const ok = () => json({ data: { webhookSubscriptionCreate: { userErrors: [] } } });
    const f = fakeFetch(WEBHOOK_TOPICS.map(ok));
    await new HttpShopifyClient('k', 's', '2026-10', f.fn).registerWebhooks(
      'a.myshopify.com',
      'shpat_1',
      'https://api/webhooks/shopify',
      WEBHOOK_TOPICS,
    );
    expect(f.calls).toHaveLength(WEBHOOK_TOPICS.length);
    expect(f.calls[0]!.url).toBe('https://a.myshopify.com/admin/api/2026-10/graphql.json');
    expect((f.calls[0]!.init.headers as Record<string, string>)['x-shopify-access-token']).toBe(
      'shpat_1',
    );
    expect(JSON.parse(String(f.calls[0]!.init.body)).variables).toEqual({
      topic: WEBHOOK_TOPICS[0],
      url: 'https://api/webhooks/shopify',
    });
  });

  it('treats "already been taken" as success (reinstall), other userErrors as failure', async () => {
    const taken = json({
      data: {
        webhookSubscriptionCreate: {
          userErrors: [{ message: 'Address for this topic has already been taken' }],
        },
      },
    });
    await new HttpShopifyClient('k', 's', 'v', fakeFetch([taken]).fn).registerWebhooks(
      'a.myshopify.com',
      't',
      'u',
      ['ORDERS_PAID'],
    );
    const bad = json({
      data: { webhookSubscriptionCreate: { userErrors: [{ message: 'Invalid topic' }] } },
    });
    await expect(
      new HttpShopifyClient('k', 's', 'v', fakeFetch([bad]).fn).registerWebhooks(
        'a.myshopify.com',
        't',
        'u',
        ['X'],
      ),
    ).rejects.toThrow(/rejected/);
    await expect(
      new HttpShopifyClient('k', 's', 'v', fakeFetch([json({ errors: [{}] })]).fn).registerWebhooks(
        'a.myshopify.com',
        't',
        'u',
        ['X'],
      ),
    ).rejects.toThrow(/rejected/);
    await expect(
      new HttpShopifyClient('k', 's', 'v', fakeFetch([json({}, 500)]).fn).registerWebhooks(
        'a.myshopify.com',
        't',
        'u',
        ['X'],
      ),
    ).rejects.toThrow(/500/);
  });
});
