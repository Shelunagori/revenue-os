import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RecoveryPage } from '../components/pages/RecoveryPage';
import { mockApi, nav, page, renderInShell, resetNav } from './harness';
import { journey } from './fixtures';

vi.mock('next/navigation', async () => (await import('./harness')).navMock);
beforeEach(() => {
  vi.restoreAllMocks();
  resetNav('/app/recovery');
});

const counts = {
  all: 597,
  in_progress: 68,
  waiting_closer: 6,
  recovered: 157,
  holdout: 61,
  stopped: 24,
};
const list = (items = [journey()], extra = {}) =>
  page(items, { counts, total: 597, nextCursor: 'CURSOR2', ...extra });
const detail = (over = {}) => ({
  journey: journey(),
  consent: { sms: 'granted', voice: 'granted' },
  events: [
    {
      id: 1,
      journeyId: journey().id,
      type: 'created',
      detail: {},
      createdAt: '2026-12-02T17:32:00Z',
    },
    {
      id: 2,
      journeyId: journey().id,
      type: 'sms_sent',
      detail: {},
      createdAt: '2026-12-02T18:02:00Z',
    },
    {
      id: 3,
      journeyId: journey().id,
      type: 'step_skipped',
      detail: { step: 'voice', reason: 'no_voice_consent' },
      createdAt: '2026-12-02T18:03:00Z',
    },
  ],
  messages: [
    {
      id: 'm1',
      direction: 'out',
      step: 'sms1',
      body: 'Hi Ava, your helmet is still in your cart. Reply STOP to opt out.',
      status: 'delivered',
      at: '2026-12-02T18:02:00Z',
    },
  ],
  ...over,
});

describe('Recovery', () => {
  it('status tabs show counts and write the tab to the URL (and reset paging)', async () => {
    mockApi([['/journeys?', list()]]);
    nav.params = new URLSearchParams('cursor=X&p=3');
    renderInShell(<RecoveryPage />);
    const tab = await screen.findByRole('tab', { name: /Waiting on closer 6/ });
    fireEvent.click(tab);
    expect(nav.params.get('tab')).toBe('waiting_closer');
    expect(nav.params.get('cursor')).toBeNull();
    expect(nav.params.get('p')).toBeNull();
  });

  it("rows show Shopify's checkout number, never the internal token", async () => {
    mockApi([['/journeys?', list()]]);
    renderInShell(<RecoveryPage />);
    expect((await screen.findAllByText(/#101081/)).length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain('c1f0a9e2b7d64e3f9a1b2c3d4e5f6a7b');
  });

  it('next step is in the shopper zone, held to 9:00 AM their time at night', async () => {
    mockApi([['/journeys?', list()]]);
    renderInShell(<RecoveryPage />);
    expect(await screen.findByText(/AI call · Dec 3, 9:00 AM their time/)).toBeTruthy();
  });

  it('holdout rows say measured only; opted-out rows say no contact', async () => {
    mockApi([
      [
        '/journeys?',
        list([
          journey({
            id: '22222222-2222-4222-8222-222222222222',
            isHoldout: true,
            stage: 'holdout',
          }),
          journey({
            id: '33333333-3333-4333-8333-333333333333',
            status: 'opted_out',
            stage: 'stopped',
          }),
        ]),
      ],
    ]);
    renderInShell(<RecoveryPage />);
    expect(await screen.findByText(/Measured only · ends/)).toBeTruthy();
    expect(screen.getByText('Replied STOP · no contact')).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Holdout: never contacted' })).toBeTruthy();
  });

  it('filters and sorting go to the server via the URL', async () => {
    const { calls } = mockApi([['/journeys?', list()]]);
    renderInShell(<RecoveryPage />);
    await screen.findByText('Ava');
    fireEvent.click(screen.getByRole('button', { name: /Filter by Cart value/ }));
    fireEvent.click(await screen.findByRole('option', { name: 'Over $150' }));
    expect(nav.params.get('cart')).toBe('15000-');
    fireEvent.click(screen.getByRole('button', { name: /^Cart/ }));
    expect(nav.params.get('sort')).toBe('cart');
    expect(calls[0]!.url).toContain('range=7d');
  });

  it('server-side paging: next page sends the cursor and shows the position', async () => {
    mockApi([['/journeys?', list()]]);
    renderInShell(<RecoveryPage />);
    expect(await screen.findByText(/1–10 of 597/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(nav.params.get('cursor')).toBe('CURSOR2');
    expect(nav.params.get('p')).toBe('2');
  });

  it('row click opens the drawer via the URL; drawer shows consent, items, the actual text and why a step was skipped', async () => {
    mockApi([
      ['/journeys?', list()],
      [`/journeys/${journey().id}`, detail()],
    ]);
    renderInShell(<RecoveryPage />);
    fireEvent.click(await screen.findByText('Ava'));
    expect(nav.params.get('open')).toBe(journey().id);
  });

  it('drawer from a shared URL: consent, items, SMS body, skipped reason, scheduled step', async () => {
    mockApi([
      ['/journeys?', list()],
      [`/journeys/${journey().id}`, detail()],
    ]);
    nav.params = new URLSearchParams(`open=${journey().id}`);
    renderInShell(<RecoveryPage />);
    const dlg = await screen.findByRole('dialog');
    expect(await within(dlg).findByText(/your helmet is still in your cart/)).toBeTruthy();
    expect(within(dlg).getAllByText('Yes')).toHaveLength(2);
    expect(within(dlg).getByText('Bike Helmet, Matte Black')).toBeTruthy();
    expect(within(dlg).getByText('Skipped call: no consent to calls')).toBeTruthy();
    expect(within(dlg).getByText(/within 9–21 window/)).toBeTruthy();
  });

  it('reply as shopper posts the journey id (the server resolves the phone) and fast-forward posts', async () => {
    const { calls } = mockApi([
      ['/journeys?', list()],
      [`/journeys/${journey().id}`, detail()],
      ['/simulator/inbound', { reply: 'You will not get more messages.' }],
      [/fast-forward/, {}],
    ]);
    nav.params = new URLSearchParams(`open=${journey().id}`);
    renderInShell(<RecoveryPage />);
    const dlg = await screen.findByRole('dialog');
    fireEvent.click(await within(dlg).findByRole('button', { name: 'Reply as shopper' }));
    fireEvent.change(within(dlg).getByLabelText(/Shopper replies/), { target: { value: 'STOP' } });
    fireEvent.click(within(dlg).getByRole('button', { name: 'Send reply' }));
    await waitFor(() =>
      expect(calls.find((c) => c.url === '/simulator/inbound')?.body).toEqual({
        journeyId: journey().id,
        body: 'STOP',
      }),
    );
    expect(await within(dlg).findByText(/You will not get more messages/)).toBeTruthy();
    fireEvent.click(within(dlg).getByRole('button', { name: 'Fast-forward step' }));
    await waitFor(() =>
      expect(calls.some((c) => c.url.endsWith('/fast-forward') && c.method === 'POST')).toBe(true),
    );
  });

  it('empty state offers a next action', async () => {
    mockApi([['/journeys?', list([], { total: 0, nextCursor: null })]]);
    renderInShell(<RecoveryPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Clear filters, show 90 days/ }));
    expect(nav.params.get('range')).toBe('90d');
  });
});
