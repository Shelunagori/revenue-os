import type { JourneySummary, OverviewResponse } from '@revenue-os/shared';

export const NY = 'America/New_York';
export function journey(over: Partial<JourneySummary> = {}): JourneySummary {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    status: 'active',
    isHoldout: false,
    nextStep: 'voice',
    // 06:02 UTC = 1:02 AM New York: must be shown as 9:00 AM their time (quiet hours)
    nextStepAt: '2026-12-03T06:02:00Z',
    startedAt: '2026-12-02T17:32:00Z',
    expiresAt: '2026-12-05T17:32:00Z',
    checkout: {
      externalId: 'c1f0a9e2b7d64e3f9a1b2c3d4e5f6a7b',
      number: '101081',
      source: 'shopify',
      totalMinor: 1630,
      currency: 'USD',
      phoneMasked: '+1*******123',
    },
    shopper: { firstName: 'Ava', itemCount: 1, items: ['Bike Helmet, Matte Black'], timeZone: NY },
    contacts: { texts: 1, clicks: 1, calls: 0 },
    stage: 'in_progress',
    ...over,
  };
}

export const overview: OverviewResponse = {
  range: '7d',
  currency: 'USD',
  recoveredThisWeekMinor: 530800,
  recoveredPrevWeekMinor: 408300,
  recoveredOrdersThisWeek: 54,
  feesThisWeekMinor: 79600,
  wallet: { currency: 'USD', balanceMinor: 52700, debtMinor: 0, paused: false },
  kpis: {
    revenue: { value: 530800, prev: 408300, spark: [1, 2, 3, 2, 4, 5, 6] },
    orders: { value: 54, prev: 46, spark: [1, 2, 2, 3, 3, 4, 4] },
    avgOrderMinor: 9830,
    runwayDays: 9,
  },
  daily: Array.from({ length: 31 }, (_, i) => ({
    date: `2026-11-${String((i % 30) + 1).padStart(2, '0')}`,
    recoveredMinor: 10000 + i * 100,
    feesMinor: 1500,
    orders: 2,
    maturing: i >= 28,
    avg7Minor: i < 6 ? null : 10000,
  })),
  funnel: {
    journeys: 597,
    contacted: 380,
    reached: 394,
    clicked: 150,
    engaged: 212,
    recovered: 157,
    viaLink: 71,
    viaCode: 19,
    viaCall: 67,
  },
  channels: [
    { channel: 'link', orders: 71, revenueMinor: 691200 },
    { channel: 'ai_call', orders: 48, revenueMinor: 470100 },
    { channel: 'human', orders: 19, revenueMinor: 326800 },
    { channel: 'code', orders: 19, revenueMinor: 154400 },
  ],
  lift: {
    absolute: 0.18,
    ci95: [0.06, 0.26],
    significant: true,
    insufficientData: false,
    treatedRate: 0.26,
    holdoutRate: 0.08,
  },
  attention: [
    { kind: 'closers', count: 6, closingSoon: 4 },
    {
      kind: 'failed_webhooks',
      count: 3,
      topic: 'checkouts/update',
      attempts: 5,
      lastError: 'store API timed out (HTTP 503) on all 5 attempts; safe to replay',
    },
    { kind: 'low_wallet', runwayDays: 9, balanceMinor: 52700 },
  ],
  activity: [
    {
      id: 1,
      journeyId: '11111111-1111-4111-8111-111111111111',
      kind: 'recovered',
      firstName: 'Ava',
      amountMinor: 7898,
      via: 'call',
      at: new Date(Date.now() - 120_000).toISOString(),
    },
    {
      id: 2,
      journeyId: '11111111-1111-4111-8111-111111111111',
      kind: 'opted_out',
      firstName: 'Mia',
      amountMinor: null,
      via: null,
      at: new Date(Date.now() - 1_080_000).toISOString(),
    },
  ],
};
