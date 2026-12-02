import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DemoButtons } from '../components/DemoButtons';
import { OverviewView, withMovingAverage } from '../components/OverviewView';
import { OperatorView } from '../components/OperatorView';
import { SettingsView } from '../components/SettingsView';
import { getAccessToken } from '../lib/api';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
beforeEach(() => vi.restoreAllMocks());

describe('landing: one-click demo', () => {
  it.each([
    ['Try as merchant', 'merchant', '/app'],
    ['Try as operator', 'operator', '/operator'],
  ])('%s logs in without a password and opens %s', async (label, as, path) => {
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      json(200, {
        accessToken: `tok-${as}`,
        user: { role: as === 'merchant' ? 'owner' : 'platform_admin' },
      }),
    );
    const go = vi.fn();
    render(<DemoButtons onDone={go} />);
    fireEvent.click(screen.getByRole('button', { name: label }));
    await waitFor(() => expect(go).toHaveBeenCalledWith(path));
    expect(JSON.parse(String(f.mock.calls[0]![1]!.body))).toEqual({ as });
    expect(getAccessToken()).toBe(`tok-${as}`);
  });

  it('explains what to do when the demo is not seeded', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      json(404, { error: { code: 'NOT_FOUND', message: 'Demo data is not seeded' } }),
    );
    render(<DemoButtons onDone={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Try as merchant' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
  });
});

const overview = {
  currency: 'USD',
  recoveredThisWeekMinor: 1248000,
  recoveredPrevWeekMinor: 1040000,
  recoveredOrdersThisWeek: 96,
  feesThisWeekMinor: 187200,
  wallet: { currency: 'USD', balanceMinor: 41250, debtMinor: 0, paused: false },
  daily: Array.from({ length: 30 }, (_, i) => ({
    date: `2026-11-${String(i + 1).padStart(2, '0')}`,
    recoveredMinor: 150000 + i * 1000,
    feesMinor: 22000,
    orders: 12,
  })),
  funnel: {
    journeys: 1200,
    contacted: 900,
    clicked: 310,
    recovered: 240,
    viaLink: 200,
    viaCode: 25,
    viaCall: 15,
  },
  lift: {
    absolute: 0.214,
    ci95: [0.181, 0.247] as [number, number],
    significant: true,
    insufficientData: false,
    treatedRate: 0.336,
    holdoutRate: 0.122,
  },
};

describe('overview: one headline number', () => {
  it('leads with "Recovered this week", the change vs last week and the holdout lift in plain words', () => {
    render(<OverviewView data={overview} />);
    expect(screen.getByText('Recovered this week')).toBeTruthy();
    expect(screen.getAllByText('$12,480').length).toBeGreaterThan(0);
    expect(screen.getByText(/up 20% from last week/i)).toBeTruthy();
    expect(screen.getByText(/21 points more often/i)).toBeTruthy();
  });

  it('shows the KPI row: recovered, orders, lift and wallet', () => {
    render(<OverviewView data={overview} />);
    for (const label of ['Recovered', 'Orders', 'Lift vs holdout', 'Wallet'])
      expect(screen.getByText(label)).toBeTruthy();
    expect(screen.getByText('96')).toBeTruthy();
    expect(screen.getByText('+21 points')).toBeTruthy();
    expect(screen.getByText('$413')).toBeTruthy();
  });

  it('the funnel never goes up: bought-after-clicking ≤ clicked, code and call buyers listed apart', () => {
    render(<OverviewView data={overview} />);
    const rows = screen.getAllByRole('listitem').map((li) => li.textContent ?? '');
    const n = (label: string) =>
      Number(
        rows
          .find((r) => r.startsWith(label))!
          .replace(label, '')
          .replace(/,/g, ''),
      );
    expect(n('Clicked the recovery link')).toBe(310);
    expect(n('Bought after clicking')).toBe(200);
    expect(screen.getByText(/with our code/)).toBeTruthy();
    expect(screen.getByText(/240 recovered orders in total/)).toBeTruthy();
  });

  it('the chart uses a trailing 7-day average (no smoothing that invents spikes)', () => {
    const daily = [0, 7, 0, 7, 0, 7, 0, 7].map((v, i) => ({
      date: `2026-11-0${i + 1}`,
      recoveredMinor: v * 100,
      feesMinor: 0,
      orders: 0,
    }));
    const points = withMovingAverage(daily);
    expect(points.slice(0, 6).every((p) => p.avg7 === null)).toBe(true);
    expect(points[6]).toEqual({ date: '2026-11-07', recovered: 0, avg7: 3 });
    expect(points[7]!.avg7).toBe(4);
  });

  it('marks the last 3 chart days as still maturing', () => {
    render(<OverviewView data={overview} />);
    expect(
      screen.getByText(
        (_, el) =>
          el?.tagName === 'P' && /The last 3 days are still maturing/.test(el.textContent ?? ''),
      ),
    ).toBeTruthy();
  });

  it('says plainly when there is not enough data for the lift yet', () => {
    render(
      <OverviewView
        data={{
          ...overview,
          lift: { ...overview.lift, insufficientData: true, significant: false },
        }}
      />,
    );
    expect(screen.getByText(/not enough holdout data yet/i)).toBeTruthy();
  });
});

describe('operator view', () => {
  const merchants = {
    days: 30,
    merchants: [
      {
        tenantId: 't1',
        name: 'Brickell Bike Supply',
        isDemo: true,
        journeys: 900,
        contacted: 700,
        recovered: 200,
        treatedRate: 0.33,
        holdoutRate: 0.12,
        recoveredRevenueMinor: 2500000,
        feesMinor: 375000,
        walletMinor: 50000,
        currency: 'USD',
      },
    ],
    totals: {
      journeys: 900,
      recovered: 200,
      recoveredRevenueMinor: 2500000,
      feesMinor: 375000,
      currency: 'USD',
    },
  };

  it('asks why before showing any merchant data, then shows the totals headline', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockImplementation(async (u) =>
      String(u).includes('/platform/merchants?')
        ? json(200, merchants)
        : json(200, {
            tenant: { id: 't1', name: 'Brickell Bike Supply' },
            journeysByStatus: { recovered: 200 },
            callsByOutcome: {},
            wallet: { balanceMinor: 50000, currency: 'USD' },
            recentCredits: [],
          }),
    );
    render(<OperatorView />);
    expect(f).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/why are you looking/i), {
      target: { value: 'weekly review' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Show merchants' }));
    expect((await screen.findAllByText('$25,000')).length).toBeGreaterThan(0); // headline (+ the single store row)
    expect(String(f.mock.calls[0]![0])).toContain('reason=weekly%20review');
    fireEvent.click(screen.getByRole('button', { name: 'Brickell Bike Supply' }));
    await waitFor(() =>
      expect(
        f.mock.calls.some(([u]) =>
          String(u).includes('/platform/merchants/t1?reason=weekly%20review'),
        ),
      ).toBe(true),
    );
  });

  it('reset demo store posts the reason', async () => {
    const f = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (u) =>
        String(u).endsWith('/demo/reset') ? json(200, { status: 'reset' }) : json(200, merchants),
      );
    render(<OperatorView />);
    fireEvent.change(screen.getByLabelText(/why are you looking/i), {
      target: { value: 'demo cleanup' },
    });
    // with the merchant list already loaded (the reload must not wipe the confirmation)
    fireEvent.click(screen.getByRole('button', { name: 'Show merchants' }));
    expect((await screen.findAllByText('$25,000')).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Reset demo store' }));
    await waitFor(() =>
      expect(
        f.mock.calls.some(
          ([u, i]) =>
            String(u).endsWith('/demo/reset') &&
            JSON.parse(String(i!.body)).reason === 'demo cleanup',
        ),
      ).toBe(true),
    );
    expect(await screen.findByText(/demo store reset/i)).toBeTruthy();
  });
});

describe('settings in the demo account', () => {
  it('shows the lock message and disables saving', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (u) => {
      const url = String(u);
      if (url.endsWith('/settings/journey'))
        return json(200, {
          simulatedMode: true,
          sms1DelayMin: 30,
          voiceDelayMin: 120,
          sms2DelayMin: 1440,
          journeyTtlMin: 4320,
          discountPercent: 10,
          holdoutPercent: 10,
          humanThresholdMinor: 20000,
        });
      if (url.endsWith('/settings/billing'))
        return json(200, { feePercent: 15, billingCurrency: 'USD' });
      if (url.endsWith('/settings/voice-attestation'))
        return json(200, {
          attested: true,
          attestedAt: '2026-08-01T00:00:00Z',
          statementVersion: 'v1',
          statement: 'I confirm ...',
        });
      if (url.includes('/ingestion/events')) return json(200, { events: [] });
      return json(200, { shopify: [], webhookKeys: [] });
    });
    render(<SettingsView isDemo />);
    expect(await screen.findByText(/changes are turned off in the demo/i)).toBeTruthy();
    // timings: minutes under an hour, hours otherwise
    expect((screen.getByLabelText('First text after (minutes)') as HTMLInputElement).value).toBe(
      '30',
    );
    expect((screen.getByLabelText('Call after (hours)') as HTMLInputElement).value).toBe('2');
    expect(
      (screen.getByLabelText('Second text with a code after (hours)') as HTMLInputElement).value,
    ).toBe('24');
    expect(
      ((await screen.findByRole('button', { name: 'Save settings' })) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });
});
