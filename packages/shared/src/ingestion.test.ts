import { describe, expect, it } from 'vitest';
import { GenericWebhookEvent, ShopDomain } from './ingestion.js';

const customer = { id: 'c_1', email: 'a@b.co', phone: '+4915112345678' };
const base = { id: 'evt_1', occurred_at: '2026-12-01T10:00:00Z' };

describe('GenericWebhookEvent', () => {
  it('accepts abandoned_checkout', () => {
    const e = GenericWebhookEvent.parse({
      ...base,
      type: 'abandoned_checkout',
      data: {
        checkout_id: 'chk_1',
        customer,
        currency: 'EUR',
        amount_minor: 4999,
        items: [{ title: 'Shoe', quantity: 1, unit_price_minor: 4999 }],
        recovery_url: 'https://shop.example/cart/abc',
      },
    });
    expect(e.type).toBe('abandoned_checkout');
  });

  it('accepts declined_payment with a reason', () => {
    expect(
      GenericWebhookEvent.safeParse({
        ...base,
        type: 'declined_payment',
        data: {
          checkout_id: 'chk_1',
          customer,
          currency: 'USD',
          amount_minor: 100,
          decline_reason: 'insufficient_funds',
        },
      }).success,
    ).toBe(true);
  });

  it('accepts sale linked to a checkout', () => {
    expect(
      GenericWebhookEvent.safeParse({
        ...base,
        type: 'sale',
        data: {
          order_id: 'o_1',
          checkout_id: 'chk_1',
          customer,
          currency: 'EUR',
          amount_minor: 4999,
        },
      }).success,
    ).toBe(true);
  });

  it('rejects unknown event types', () => {
    expect(GenericWebhookEvent.safeParse({ ...base, type: 'refund', data: {} }).success).toBe(
      false,
    );
  });

  it('rejects float or negative amounts (money is integer minor units)', () => {
    const mk = (amount_minor: number) =>
      GenericWebhookEvent.safeParse({
        ...base,
        type: 'sale',
        data: { order_id: 'o', customer, currency: 'EUR', amount_minor },
      });
    expect(mk(49.99).success).toBe(false);
    expect(mk(-1).success).toBe(false);
  });

  it('rejects a lowercase or wrong-length currency', () => {
    expect(
      GenericWebhookEvent.safeParse({
        ...base,
        type: 'sale',
        data: { order_id: 'o', customer, currency: 'eur', amount_minor: 1 },
      }).success,
    ).toBe(false);
  });

  it('requires a customer with at least an email or phone', () => {
    expect(
      GenericWebhookEvent.safeParse({
        ...base,
        type: 'abandoned_checkout',
        data: { checkout_id: 'c', customer: { id: 'x' }, currency: 'EUR', amount_minor: 1 },
      }).success,
    ).toBe(false);
  });

  it('rejects unknown top-level keys', () => {
    expect(
      GenericWebhookEvent.safeParse({
        ...base,
        tenant_id: 'x',
        type: 'sale',
        data: { order_id: 'o', customer, currency: 'EUR', amount_minor: 1 },
      }).success,
    ).toBe(false);
  });
});

describe('ShopDomain', () => {
  it('accepts *.myshopify.com and lowercases', () => {
    expect(ShopDomain.parse('My-Store.myshopify.com')).toBe('my-store.myshopify.com');
  });
  it('rejects other hosts and injection attempts', () => {
    for (const bad of [
      'evil.com',
      'x.myshopify.com.evil.com',
      'x.myshopify.com/path',
      '-x.myshopify.com',
      'a b.myshopify.com',
    ]) {
      expect(ShopDomain.safeParse(bad).success, bad).toBe(false);
    }
  });
});
