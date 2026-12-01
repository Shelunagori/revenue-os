import { describe, expect, it } from 'vitest';
import { convertMinor, parseEcbDaily } from '../src/modules/billing/fx.js';
import { feeFor, proportionalReversal } from '../src/modules/billing/fees.js';
import { isPreviewBot } from '../src/modules/billing/links.js';
import { newcombeDiff, twoProportionPValue, wilson } from '../src/modules/billing/stats.js';

const ECB = `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
  <gesmes:subject>Reference rates</gesmes:subject>
  <Cube><Cube time="2026-11-30">
    <Cube currency="USD" rate="1.0512"/><Cube currency="JPY" rate="160.25"/><Cube currency="GBP" rate="0.8301"/>
  </Cube></Cube>
</gesmes:Envelope>`;

describe('ECB rates', () => {
  it('parses the daily XML (date + per-EUR rates)', () => {
    expect(parseEcbDaily(ECB)).toEqual({
      date: '2026-11-30',
      rates: { USD: 1.0512, JPY: 160.25, GBP: 0.8301 },
    });
  });
  it('rejects a malformed document', () => {
    expect(() => parseEcbDaily('<html>oops</html>')).toThrow(/ECB/);
  });
});

describe('currency conversion (minor units, per-currency exponent)', () => {
  const r = { EUR: 1, USD: 1.0512, JPY: 160.25, GBP: 0.8301 };
  it('EUR -> USD', () => {
    expect(convertMinor(4999, 'EUR', 'USD', r)).toEqual({ amountMinor: 5255, rate: 1.0512 }); // 49.99 * 1.0512 = 52.549 -> 52.55
  });
  it('EUR -> JPY (0 decimals) and JPY -> USD', () => {
    expect(convertMinor(1000, 'EUR', 'JPY', r).amountMinor).toBe(1603); // 10.00 EUR -> 1602.5 -> 1603
    expect(convertMinor(16025, 'JPY', 'USD', r).amountMinor).toBe(10512); // 100 EUR worth
  });
  it('cross rate GBP -> USD goes through EUR', () => {
    const c = convertMinor(10000, 'GBP', 'USD', r);
    expect(c.amountMinor).toBe(12664); // 100 / 0.8301 * 1.0512 = 126.6353 -> 126.64
    expect(c.rate).toBeCloseTo(1.0512 / 0.8301, 8);
  });
  it('same currency is identity', () => {
    expect(convertMinor(123, 'USD', 'USD', r)).toEqual({ amountMinor: 123, rate: 1 });
  });
  it('missing rate throws', () => {
    expect(() => convertMinor(1, 'CHF', 'USD', r)).toThrow(/CHF/);
  });
});

describe('fees', () => {
  it('percentage in basis points, rounded half-up, integer math', () => {
    expect(feeFor(5255, 1500)).toBe(788); // 788.25
    expect(feeFor(10, 1500)).toBe(2); // 1.5 -> 2
    expect(feeFor(0, 1500)).toBe(0);
    expect(feeFor(9_007_199_254_740, 1500)).toBe(1_351_079_888_211); // bigint-safe
  });
  it('partial refunds reverse proportionally, never more than what is left', () => {
    expect(
      proportionalReversal({
        feeMinor: 750,
        orderMinor: 5000,
        refundMinor: 2500,
        alreadyReversed: 0,
      }),
    ).toBe(375);
    expect(
      proportionalReversal({
        feeMinor: 750,
        orderMinor: 5000,
        refundMinor: 5000,
        alreadyReversed: 375,
      }),
    ).toBe(375);
    expect(
      proportionalReversal({
        feeMinor: 750,
        orderMinor: 5000,
        refundMinor: 9999,
        alreadyReversed: 0,
      }),
    ).toBe(750);
    expect(
      proportionalReversal({ feeMinor: 751, orderMinor: 3, refundMinor: 1, alreadyReversed: 0 }),
    ).toBe(250); // floor: never over-refund fee
  });
});

describe('link-preview bots never count as clicks', () => {
  it.each([
    'facebookexternalhit/1.1',
    'WhatsApp/2.23.20.0',
    'Mozilla/5.0 (compatible; Twitterbot/1.0)',
    'Slackbot-LinkExpanding 1.0',
    'TelegramBot (like TwitterBot)',
    'Mozilla/5.0 (Macintosh) AppleWebKit/605 (KHTML, like Gecko) Version/17 Safari/605 facebookexternalhit/1.1 Facebot Twitterbot/1.0', // iMessage preview
    'Discordbot/2.0',
    'LinkedInBot/1.0',
    'Googlebot/2.1',
    '',
  ])('%s', (ua) => expect(isPreviewBot(ua, 'GET')).toBe(true));
  it('a real mobile browser counts; HEAD never counts', () => {
    const ios =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
    expect(isPreviewBot(ios, 'GET')).toBe(false);
    expect(isPreviewBot(ios, 'HEAD')).toBe(true);
  });
});

describe('statistics', () => {
  it('Wilson interval matches known values', () => {
    const w = wilson(81, 263);
    expect(w.low).toBeCloseTo(0.2553, 3);
    expect(w.high).toBeCloseTo(0.3662, 3);
  });
  it('Newcombe hybrid-score CI for a difference (Newcombe 1998, example: 56/70 vs 48/80)', () => {
    const d = newcombeDiff(56, 70, 48, 80);
    expect(d.diff).toBeCloseTo(0.2, 10);
    expect(d.low).toBeCloseTo(0.0524, 3);
    expect(d.high).toBeCloseTo(0.3339, 3);
  });
  it('degenerate inputs are safe', () => {
    expect(newcombeDiff(0, 0, 0, 10)).toMatchObject({ diff: null });
    const allZero = newcombeDiff(0, 50, 0, 50);
    expect(allZero.diff).toBe(0);
    expect(allZero.low).toBeLessThan(0);
    expect(allZero.high).toBeGreaterThan(0);
  });
  it('two-proportion z-test p-value', () => {
    expect(twoProportionPValue(56, 70, 48, 80)).toBeCloseTo(0.0081, 3);
    expect(twoProportionPValue(10, 100, 10, 100)).toBeCloseTo(1, 6);
  });
});
