import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BillingPanel } from '../components/BillingPanel';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const report = {
  from: '2026-11-01',
  to: '2026-11-30',
  method: 'Intent-to-treat ...',
  treated: { journeys: 70, converted: 56, rate: 0.8, ci95: [0.69, 0.88] },
  holdout: { journeys: 80, converted: 48, rate: 0.6, ci95: [0.49, 0.7] },
  lift: { absolute: 0.2, ci95: [0.0524, 0.3339], relative: 0.333, pValue: 0.008 },
  revenue: {
    currency: 'USD',
    treatedPerJourneyMinor: 5250,
    holdoutPerJourneyMinor: 2100,
    incrementalMinor: 31500,
    feesBilledMinor: 4000,
    unconvertedOrders: 0,
  },
  significant: true,
  insufficientData: false,
  excludedOpenWindows: 3,
};

function route(
  wallet: object,
  topup: () => Response = () => json(201, { topupId: 'x', status: 'active' }),
) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/billing/wallet')) return json(200, wallet);
    if (url.endsWith('/billing/credits'))
      return json(200, {
        credits: [
          {
            id: '00000000-0000-0000-0000-000000000001',
            orderExternalId: '9001',
            status: 'credited',
            reasons: ['link_click'],
            orderAmountMinor: 5000,
            orderCurrency: 'EUR',
            feeMinor: 788,
            feeCurrency: 'USD',
            reversedFeeMinor: 0,
            taggedOnShopify: true,
            evaluatedAt: '2026-12-01T11:01:00Z',
          },
        ],
      });
    if (url.includes('/reports/incrementality')) return json(200, report);
    if (url.endsWith('/billing/topups') && init?.method === 'POST') return topup();
    return json(404, {});
  });
}

beforeEach(() => vi.restoreAllMocks());

describe('BillingPanel', () => {
  it('shows balance, credited orders with reasons, and the lift with its CI', async () => {
    route({ currency: 'USD', balanceMinor: 9212, debtMinor: 0, paused: false });
    render(<BillingPanel />);
    expect(await screen.findByText('$92.12')).toBeTruthy();
    expect(screen.getByText('Clicked link')).toBeTruthy();
    expect(screen.getByText('Ours')).toBeTruthy();
    expect(screen.getByText('$7.88')).toBeTruthy();
    expect(await screen.findByText(/20 points more often/)).toBeTruthy();
    expect(screen.getByText(/between 5 and 33 points/)).toBeTruthy();
    expect(screen.getByText(/\$315 in extra sales/)).toBeTruthy();
  });

  it('shows debt and the paused banner when the wallet is empty', async () => {
    route({ currency: 'USD', balanceMinor: -10750, debtMinor: 10750, paused: true });
    render(<BillingPanel />);
    expect(await screen.findByText(/new contacts are paused/i)).toBeTruthy();
    expect(screen.getByText(/debt \$107\.50/i)).toBeTruthy();
  });

  it('Shopify top-up redirects to the confirmation URL', async () => {
    const f = route({ currency: 'USD', balanceMinor: 0, debtMinor: 0, paused: true }, () =>
      json(201, {
        topupId: 'x',
        status: 'pending',
        confirmationUrl: 'https://acme.myshopify.com/admin/charges/1/confirm',
      }),
    );
    const navigate = vi.fn();
    render(<BillingPanel navigate={navigate} />);
    fireEvent.click(await screen.findByRole('button', { name: '$100' }));
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('https://acme.myshopify.com/admin/charges/1/confirm'),
    );
    expect(
      f.mock.calls.some(
        ([u, i]) =>
          String(u).endsWith('/billing/topups') && JSON.parse(String(i!.body)).amountMajor === 100,
      ),
    ).toBe(true);
  });
});

describe('BillingPanel list', () => {
  it('shows the 15 latest orders and expands on request', async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({
      id: `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`,
      orderExternalId: `o${i}`,
      status: 'credited',
      reasons: ['answered_call'],
      orderAmountMinor: 1000,
      orderCurrency: 'USD',
      feeMinor: 150,
      feeCurrency: 'USD',
      reversedFeeMinor: 0,
      taggedOnShopify: false,
      evaluatedAt: '2026-12-01T00:00:00Z',
    }));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/billing/wallet'))
        return json(200, { currency: 'USD', balanceMinor: 100, debtMinor: 0, paused: false });
      if (url.endsWith('/billing/credits')) return json(200, { credits: many });
      return json(200, report);
    });
    render(<BillingPanel />);
    expect(await screen.findByText('o0')).toBeTruthy();
    expect(screen.queryByText('o20')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /show all 40/i }));
    expect(screen.getByText('o39')).toBeTruthy();
  });
});
