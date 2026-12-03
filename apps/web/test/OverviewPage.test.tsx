import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OverviewPage } from '../components/pages/OverviewPage';
import { json, mockApi, nav, page, renderInShell, resetNav } from './harness';
import { overview } from './fixtures';

vi.mock('next/navigation', async () => (await import('./harness')).navMock);
beforeEach(() => {
  vi.restoreAllMocks();
  resetNav('/app');
});

describe('Overview', () => {
  it('shows the 4 KPI cards with deltas vs the previous period, lift CI and wallet runway', async () => {
    mockApi([['/overview', overview]]);
    renderInShell(<OverviewPage />);
    const rev = await screen.findByRole('region', { name: 'Recovered revenue' });
    expect(within(rev).getByText('$5,308')).toBeTruthy();
    expect(within(rev).getByText(/30%/)).toBeTruthy();
    expect(within(rev).getByText(/vs \$4,083 previous 7 days/)).toBeTruthy();
    expect(screen.getByText('+18 pts')).toBeTruthy();
    expect(screen.getByText(/95% CI 6–26 pts · significant/)).toBeTruthy();
    expect(screen.getByText(/≈ 9 days at current pace/)).toBeTruthy();
  });

  it('the range lives in the URL and is sent to the API', async () => {
    const { calls } = mockApi([['/overview', overview]]);
    renderInShell(<OverviewPage />);
    await screen.findByText('$5,308');
    fireEvent.click(screen.getByRole('radio', { name: '30 days' }));
    expect(nav.params.get('range')).toBe('30d');
    expect(calls[0]!.url).toBe('/overview?range=7d');
  });

  it('needs attention: closers, failed webhooks with a working Replay, low wallet', async () => {
    const { calls } = mockApi([
      ['/overview', overview],
      ['/ingestion/events?status=failed', page([{ id: 'e1' }, { id: 'e2' }])],
      [/\/ingestion\/events\/e\d\/replay/, () => json(202, { status: 'pending' })],
    ]);
    renderInShell(<OverviewPage />);
    expect(await screen.findByText('6 shoppers waiting for a closer')).toBeTruthy();
    expect(screen.getByText(/safe to replay/)).toBeTruthy();
    expect(screen.getByText('Wallet covers ~9 days')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Replay' }));
    await waitFor(() => expect(calls.filter((c) => c.url.endsWith('/replay'))).toHaveLength(2));
    expect((await screen.findByRole('status')).textContent).toMatch(/Replayed 2/);
  });

  it('funnel, channels and the live feed (first names only)', async () => {
    mockApi([['/overview', overview]]);
    renderInShell(<OverviewPage />);
    expect(await screen.findByText('Engaged (click or conversation)')).toBeTruthy();
    expect(screen.getByText('Cart link (SMS)')).toBeTruthy();
    expect(screen.getByText('$6,912')).toBeTruthy();
    expect(screen.getByText('Ava · $78.98 after call')).toBeTruthy();
    expect(screen.getByText('Mia replied STOP')).toBeTruthy();
  });

  it('chart is described for screen readers, incl. the maturing days', async () => {
    mockApi([['/overview', overview]]);
    renderInShell(<OverviewPage />);
    expect(await screen.findByLabelText(/last 3 days are still maturing/)).toBeTruthy();
  });

  it('error state with retry', async () => {
    let n = 0;
    mockApi([
      [
        '/overview',
        () => (n++ === 0 ? json(500, { error: { code: 'INTERNAL', message: 'boom' } }) : overview),
      ],
    ]);
    renderInShell(<OverviewPage />);
    fireEvent.click(await screen.findByRole('button', { name: /try again/i }));
    expect(await screen.findByText('$5,308')).toBeTruthy();
  });

  it('says plainly when there is not enough holdout data', async () => {
    mockApi([
      [
        '/overview',
        {
          ...overview,
          lift: { ...overview.lift, absolute: null, ci95: null, insufficientData: true },
        },
      ],
    ]);
    renderInShell(<OverviewPage />);
    expect(await screen.findByText('Not yet')).toBeTruthy();
  });
});
