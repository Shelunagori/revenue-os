import { describe, expect, it } from 'vitest';
import { GenericWebhookEvent } from './ingestion.js';
import { JourneySettings, JourneySettingsUpdate, ManualConsentBody } from './orchestration.js';

const base = { id: 'e', occurred_at: '2026-12-01T10:00:00Z', type: 'abandoned_checkout' };
const data = (customer: unknown) => ({
  checkout_id: 'c',
  customer,
  currency: 'EUR',
  amount_minor: 1,
});

describe('generic consent field', () => {
  it('accepts explicit, timestamped consent per channel', () => {
    const r = GenericWebhookEvent.safeParse({
      ...base,
      data: data({
        phone: '+4915112345678',
        consent: {
          sms: { granted: true, collected_at: '2026-12-01T09:59:00Z', source: 'checkout_checkbox' },
          voice: { granted: false, collected_at: '2026-12-01T09:59:00Z' },
        },
      }),
    });
    expect(r.success).toBe(true);
  });

  it('rejects consent without collected_at (must be provable)', () => {
    expect(
      GenericWebhookEvent.safeParse({
        ...base,
        data: data({ phone: '+4915112345678', consent: { sms: { granted: true } } }),
      }).success,
    ).toBe(false);
  });

  it('rejects consent without a phone', () => {
    expect(
      GenericWebhookEvent.safeParse({
        ...base,
        data: data({
          email: 'a@b.co',
          consent: { sms: { granted: true, collected_at: '2026-12-01T09:59:00Z' } },
        }),
      }).success,
    ).toBe(false);
  });

  it('sale accepts an optional discount_code', () => {
    expect(
      GenericWebhookEvent.safeParse({
        id: 's',
        type: 'sale',
        occurred_at: '2026-12-01T10:00:00Z',
        data: {
          order_id: 'o',
          customer: { email: 'a@b.co' },
          currency: 'EUR',
          amount_minor: 1,
          discount_code: 'BACK10-ABC123',
        },
      }).success,
    ).toBe(true);
  });
});

describe('journey settings', () => {
  it('defaults mirror the approved flow', () => {
    expect(JourneySettings.parse({})).toMatchObject({
      simulatedMode: true,
      sms1DelayMin: 30,
      voiceDelayMin: 120,
      sms2DelayMin: 1440,
      journeyTtlMin: 4320,
      discountPercent: 10,
      holdoutPercent: 10,
    });
  });
  it('rejects out-of-order delays', () => {
    expect(JourneySettingsUpdate.safeParse({ sms1DelayMin: 200, voiceDelayMin: 120 }).success).toBe(
      false,
    );
  });
  it('rejects holdout above 50%', () => {
    expect(JourneySettingsUpdate.safeParse({ holdoutPercent: 80 }).success).toBe(false);
  });
});

describe('manual consent', () => {
  it('requires E.164, channel, action and a note', () => {
    expect(
      ManualConsentBody.safeParse({
        phone: '+4915112345678',
        channel: 'voice',
        action: 'granted',
        note: 'recorded call 12/01',
      }).success,
    ).toBe(true);
    expect(
      ManualConsentBody.safeParse({
        phone: '015112345678',
        channel: 'voice',
        action: 'granted',
        note: 'x',
      }).success,
    ).toBe(false);
  });
});
