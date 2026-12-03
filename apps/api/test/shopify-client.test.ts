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
      expiring: '1',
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
    const bad = json({
      data: {
        webhookSubscriptionCreate: { userErrors: [{ field: ['topic'], message: 'Invalid topic' }] },
      },
    });
    const r = await new HttpShopifyClient(
      'k',
      's',
      'v',
      fakeFetch([taken, bad]).fn,
    ).registerWebhooks('a.myshopify.com', 't', 'u', ['ORDERS_PAID', 'X']);
    expect(r).toEqual([
      { topic: 'ORDERS_PAID', ok: true, error: null },
      { topic: 'X', ok: false, error: 'Invalid topic (topic)' },
    ]);
  });

  it("each topic is independent: a 403 keeps Shopify's body as the error, the rest still register", async () => {
    const ok = () => json({ data: { webhookSubscriptionCreate: { userErrors: [] } } });
    const f = fakeFetch([
      json({ errors: 'Access denied for checkouts/create webhook topic.' }, 403),
      new Error('socket hang up'),
      json({ errors: [{ message: 'Throttled' }] }),
      json({}, 500),
      ok(),
    ]);
    const r = await new HttpShopifyClient('k', 's', 'v', f.fn).registerWebhooks(
      'a.myshopify.com',
      'shpat_secret',
      'u',
      ['CHECKOUTS_CREATE', 'A', 'B', 'C', 'ORDERS_PAID'],
    );
    expect(f.calls).toHaveLength(5);
    expect(r[0]).toEqual({
      topic: 'CHECKOUTS_CREATE',
      ok: false,
      error: 'HTTP 403: {"errors":"Access denied for checkouts/create webhook topic."}',
    });
    expect(r[1]).toMatchObject({ ok: false, error: expect.stringMatching(/socket hang up/) });
    expect(r[2]).toMatchObject({ ok: false, error: expect.stringMatching(/Throttled/) });
    expect(r[3]).toMatchObject({ ok: false, error: expect.stringMatching(/^HTTP 500/) });
    expect(r[4]).toEqual({ topic: 'ORDERS_PAID', ok: true, error: null });
    expect(JSON.stringify(r)).not.toContain('shpat_secret');
  });

  it('a huge error body is truncated and any token-looking string is redacted', async () => {
    const f = fakeFetch([json({ errors: `bad shpat_abc123 ${'x'.repeat(2000)}` }, 403)]);
    const [r] = await new HttpShopifyClient('k', 's', 'v', f.fn).registerWebhooks(
      'a.myshopify.com',
      't',
      'u',
      ['A'],
    );
    expect(r!.error!.length).toBeLessThanOrEqual(520);
    expect(r!.error).not.toContain('shpat_abc123');
  });

  it('creates a single-use, once-per-customer percentage discount via discountCodeBasicCreate', async () => {
    const f = fakeFetch([
      json({
        data: {
          discountCodeBasicCreate: {
            codeDiscountNode: { id: 'gid://shopify/DiscountCodeNode/9' },
            userErrors: [],
          },
        },
      }),
    ]);
    const c = new HttpShopifyClient('k', 's', '2026-10', f.fn);
    expect(
      await c.createDiscountCode('a.myshopify.com', 'shpat', {
        code: 'BACK10-ABCDEF',
        percent: 10,
        endsAt: '2026-12-04T10:00:00.000Z',
      }),
    ).toEqual({
      id: 'gid://shopify/DiscountCodeNode/9',
    });
    const input = JSON.parse(String(f.calls[0]!.init.body)).variables.input;
    expect(input).toMatchObject({
      code: 'BACK10-ABCDEF',
      usageLimit: 1,
      appliesOncePerCustomer: true,
      endsAt: '2026-12-04T10:00:00.000Z',
      customerGets: { value: { percentage: 0.1 }, items: { all: true } },
    });
  });

  it('surfaces discount userErrors and HTTP failures', async () => {
    const rejected = json({
      data: {
        discountCodeBasicCreate: {
          codeDiscountNode: null,
          userErrors: [{ message: 'Code must be unique' }],
        },
      },
    });
    const d = { code: 'X', percent: 10, endsAt: '2026-12-04T10:00:00.000Z' };
    await expect(
      new HttpShopifyClient('k', 's', 'v', fakeFetch([rejected]).fn).createDiscountCode(
        'a.myshopify.com',
        't',
        d,
      ),
    ).rejects.toThrow(/unique/);
    await expect(
      new HttpShopifyClient('k', 's', 'v', fakeFetch([json({}, 502)]).fn).createDiscountCode(
        'a.myshopify.com',
        't',
        d,
      ),
    ).rejects.toThrow(/502/);
    await expect(
      new HttpShopifyClient(
        'k',
        's',
        'v',
        fakeFetch([json({ errors: [{}] })]).fn,
      ).createDiscountCode('a.myshopify.com', 't', d),
    ).rejects.toThrow(/errors/);
  });

  it('billing: one-time charge create + status, and tagsAdd on orders', async () => {
    const f = fakeFetch([
      json({
        data: {
          appPurchaseOneTimeCreate: {
            appPurchaseOneTime: { id: 'gid://shopify/AppPurchaseOneTime/1' },
            confirmationUrl: 'https://a/confirm',
            userErrors: [],
          },
        },
      }),
      json({ data: { node: { id: 'gid://shopify/AppPurchaseOneTime/1', status: 'ACTIVE' } } }),
      json({ data: { tagsAdd: { userErrors: [] } } }),
    ]);
    const c = new HttpShopifyClient('k', 's', '2026-10', f.fn);
    expect(
      await c.createOneTimeCharge('a.myshopify.com', 't', {
        name: 'Top-up',
        amount: '100.00',
        returnUrl: 'https://r',
        test: true,
      }),
    ).toEqual({
      id: 'gid://shopify/AppPurchaseOneTime/1',
      confirmationUrl: 'https://a/confirm',
    });
    expect(JSON.parse(String(f.calls[0]!.init.body)).variables).toEqual({
      name: 'Top-up',
      price: { amount: '100.00', currencyCode: 'USD' },
      returnUrl: 'https://r',
      test: true,
    });
    expect(
      await c.getOneTimeCharge('a.myshopify.com', 't', 'gid://shopify/AppPurchaseOneTime/1'),
    ).toEqual({ id: 'gid://shopify/AppPurchaseOneTime/1', status: 'ACTIVE' });
    await c.tagOrder('a.myshopify.com', 't', 'gid://shopify/Order/9', ['revenue-os']);
    expect(JSON.parse(String(f.calls[2]!.init.body)).variables).toEqual({
      id: 'gid://shopify/Order/9',
      tags: ['revenue-os'],
    });
  });

  it('billing errors surface', async () => {
    const bad = json({
      data: {
        appPurchaseOneTimeCreate: {
          appPurchaseOneTime: null,
          confirmationUrl: null,
          userErrors: [{ message: 'not allowed' }],
        },
      },
    });
    await expect(
      new HttpShopifyClient('k', 's', 'v', fakeFetch([bad]).fn).createOneTimeCharge(
        'a.myshopify.com',
        't',
        { name: 'x', amount: '1.00', returnUrl: 'https://r', test: true },
      ),
    ).rejects.toThrow(/not allowed/);
    await expect(
      new HttpShopifyClient(
        'k',
        's',
        'v',
        fakeFetch([json({ data: { node: null } })]).fn,
      ).getOneTimeCharge('a.myshopify.com', 't', 'x'),
    ).rejects.toThrow(/not found/);
    await expect(
      new HttpShopifyClient(
        'k',
        's',
        'v',
        fakeFetch([json({ data: { tagsAdd: { userErrors: [{ message: 'x' }] } } })]).fn,
      ).tagOrder('a.myshopify.com', 't', 'g', ['t']),
    ).rejects.toThrow(/tagsAdd/);
  });
});
