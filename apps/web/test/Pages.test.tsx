import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { IncrementalityReport } from '@revenue-os/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ClosersPage } from '../components/pages/ClosersPage';
import { ConversationsPage } from '../components/pages/ConversationsPage';
import { IntegrationsPage } from '../components/pages/IntegrationsPage';
import { OperatorPage } from '../components/pages/OperatorPage';
import { SettingsPage } from '../components/pages/SettingsPage';
import { WalletPage } from '../components/pages/WalletPage';
import { IncrementalityPage } from '../components/pages/IncrementalityPage';
import { json, ME, mockApi, nav, page, renderInShell, resetNav } from './harness';
import { NY } from './fixtures';

vi.mock('next/navigation', async () => (await import('./harness')).navMock);
beforeEach(() => {
  vi.restoreAllMocks();
  resetNav('/app');
});
const shopper = {
  firstName: 'Emma',
  itemCount: 2,
  items: ['Road Bike Saddle', 'Bottle Cage'],
  timeZone: NY,
};

describe('Conversations', () => {
  const convo = {
    id: '11111111-1111-4111-8111-111111111111',
    checkoutExternalId: 'f00dfeedc0ffee000000000000000001',
    checkoutNumber: '101074',
    shopper,
    channels: ['sms', 'call'],
    lastAt: new Date().toISOString(),
    lastKind: 'call',
    preview: 'AI call · link sent',
    outcome: 'talked',
    messageCount: 1,
    callCount: 1,
  };
  const thread = (status = 'completed') => ({
    conversation: convo,
    entries: [
      {
        kind: 'sms',
        id: 'm1',
        direction: 'out',
        body: 'Hi Emma, your saddle is waiting.',
        status: 'delivered',
        at: '2026-12-02T18:00:00Z',
      },
      {
        kind: 'call',
        id: 'c1',
        mode: 'ai',
        provider: 'simulated',
        status,
        outcome: status === 'completed' ? 'handoff' : null,
        at: '2026-12-02T19:00:00Z',
        turns:
          status === 'completed'
            ? [
                {
                  seq: 1,
                  speaker: 'agent',
                  text: 'Hi, this is an automated assistant calling for Brickell Bike Supply.',
                  at: null,
                },
              ]
            : [],
      },
    ],
  });
  it('one inbox for texts and calls; the first thread opens with the transcript (disclosure first)', async () => {
    mockApi([
      ['/conversations?', page([convo])],
      ['/conversations/', thread()],
    ]);
    renderInShell(<ConversationsPage />);
    expect(await screen.findByText('Hi Emma, your saddle is waiting.')).toBeTruthy();
    expect(screen.getByText(/automated assistant/)).toBeTruthy();
    expect(screen.getAllByText('Talked').length).toBeGreaterThan(0);
    expect(screen.getAllByText(/#101074/).length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain('f00dfeedc0ffee000000000000000001');
  });
  it('a conversation with nothing yet has no outcome chip (no "No reply yet")', async () => {
    mockApi([
      ['/conversations?', page([{ ...convo, outcome: null }])],
      ['/conversations/', { ...thread(), conversation: { ...convo, outcome: null } }],
    ]);
    renderInShell(<ConversationsPage />);
    await screen.findByText('Hi Emma, your saddle is waiting.');
    expect(screen.queryByText(/No reply yet/)).toBeNull();
  });
  it('opens a real conversation first (a reply or a talked call), not the newest one-way text', async () => {
    const quiet = { ...convo, id: '22222222-2222-4222-8222-222222222222', outcome: null };
    const { calls } = mockApi([
      ['/conversations?', page([quiet, convo])],
      ['/conversations/', thread()],
    ]);
    renderInShell(<ConversationsPage />);
    await screen.findByText(/automated assistant/);
    expect(calls.some((c) => c.url === `/conversations/${convo.id}`)).toBe(true);
  });
  it('channel filter writes the URL', async () => {
    mockApi([
      ['/conversations?', page([convo])],
      ['/conversations/', thread()],
    ]);
    renderInShell(<ConversationsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Filter by Channel/ }));
    fireEvent.click(await screen.findByRole('option', { name: 'Calls' }));
    expect(nav.params.get('channel')).toBe('call');
  });
  it('a ringing simulated call can be answered as the customer or sent to voicemail', async () => {
    const { calls } = mockApi([
      ['/conversations?', page([convo])],
      ['/conversations/', thread('ringing')],
      [/\/simulator\/calls\/c1\/answer/, () => json(200, {})],
    ]);
    renderInShell(<ConversationsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Send to voicemail' }));
    await waitFor(() =>
      expect(calls.find((c) => c.url.endsWith('/answer'))?.body).toEqual({ answeredBy: 'machine' }),
    );
  });
});

describe('Closer queue', () => {
  const task = (over = {}) => ({
    id: '44444444-4444-4444-8444-444444444444',
    journeyId: '11111111-1111-4111-8111-111111111111',
    reason: 'customer_request',
    status: 'pending',
    notBefore: new Date(Date.now() - 3_600_000).toISOString(),
    notAfter: new Date(Date.now() + 3 * 3_600_000).toISOString(),
    phoneMasked: '+1*******123',
    claimedBy: null,
    attempts: 0,
    totalMinor: 17648,
    currency: 'USD',
    shopper,
    windowOpen: true,
    ...over,
  });
  it('shows words not codes, time left, and a Claim per row; claim opens the outcome dialog with the full phone', async () => {
    const { calls } = mockApi([
      ['/human-queue', page([task()])],
      ['/settings/features', { humanBridge: false }],
      [
        /\/call-tasks\/.*\/claim/,
        { taskId: task().id, phone: '+13055550123', cart: { totalMinor: 17648, currency: 'USD' } },
      ],
      [/\/call-tasks\/.*\/outcome/, () => json(200, {})],
    ]);
    renderInShell(<ClosersPage />);
    expect(await screen.findByText('Asked for a person')).toBeTruthy();
    expect(screen.getByText('Closes in 3 h')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Claim call with Emma' }));
    const dlg = await screen.findByRole('dialog');
    expect(within(dlg).getByText(/\+13055550123/)).toBeTruthy();
    expect(within(dlg).queryByRole('button', { name: 'Bridge call' })).toBeNull();
    fireEvent.change(within(dlg).getByLabelText('Outcome'), { target: { value: 'no_answer' } });
    fireEvent.click(within(dlg).getByRole('button', { name: 'Save outcome' }));
    await waitFor(() =>
      expect(calls.find((c) => c.url.endsWith('/outcome'))?.body).toEqual({ outcome: 'no_answer' }),
    );
  });
  it('a closed window gets an outline button and "Opens 9:00 AM their time"', async () => {
    const night = new Date();
    mockApi([
      ['/human-queue', page([task({ windowOpen: false, notBefore: '2099-01-01T14:00:00Z' })])],
      ['/settings/features', { humanBridge: true }],
    ]);
    renderInShell(<ClosersPage />);
    expect(await screen.findByText(/Opens 9:00 AM their time/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Claim call/ }).className).toContain('btn-secondary');
    void night;
  });
  it('on a phone the queue is a card list (no cut-off table), Claim still works', async () => {
    const mm = window.matchMedia;
    window.matchMedia = ((q: string) => ({
      matches: true,
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    try {
      mockApi([
        ['/human-queue', page([task()])],
        ['/settings/features', { humanBridge: false }],
      ]);
      renderInShell(<ClosersPage />);
      const list = await screen.findByRole('list', { name: 'Closer queue' });
      expect(screen.queryByRole('table')).toBeNull();
      expect(within(list).getByText('Asked for a person')).toBeTruthy();
      expect(within(list).getByRole('button', { name: 'Claim call with Emma' })).toBeTruthy();
    } finally {
      window.matchMedia = mm;
    }
  });
  it('sorting by cart is a server request', async () => {
    mockApi([
      ['/human-queue', page([task()])],
      ['/settings/features', { humanBridge: false }],
    ]);
    renderInShell(<ClosersPage />);
    fireEvent.click(await screen.findByRole('button', { name: /^Cart/ }));
    expect(nav.params.get('sort')).toBe('cart');
    expect(nav.params.get('dir')).toBe('desc');
  });
});

describe('Wallet & billing', () => {
  const base = (wallet = { currency: 'USD', balanceMinor: 52700, debtMinor: 0, paused: false }) =>
    mockApi([
      ['/billing/wallet', wallet],
      ['/overview', { kpis: { runwayDays: 9 } }],
      [
        '/billing/credits',
        page([
          {
            id: 'c1',
            orderExternalId: '501030',
            status: 'credited',
            reasons: ['link_click'],
            orderAmountMinor: 13387,
            orderCurrency: 'USD',
            feeMinor: 2008,
            feeCurrency: 'USD',
            reversedFeeMinor: 0,
            taggedOnShopify: true,
            evaluatedAt: null,
          },
        ]),
      ],
      [
        '/billing/ledger',
        page([
          {
            id: 'l1',
            kind: 'fee',
            description: 'Fee for order 501030',
            walletAmountMinor: -2008,
            currency: 'USD',
            fx: null,
            createdAt: '2026-12-02T10:00:00Z',
            orderExternalId: '501030',
            balanceAfterMinor: 52700,
          },
        ]),
      ],
      [
        '/billing/topups',
        { status: 'pending', confirmationUrl: 'https://admin.shopify.com/charges/1' },
      ],
    ]);
  it('balance with runway, ledger with balance after, credited orders with reasons', async () => {
    base();
    renderInShell(<WalletPage />);
    expect(await screen.findByText(/≈ 9 days/)).toBeTruthy();
    expect(await screen.findByText('−$20.08')).toBeTruthy();
    expect(screen.getAllByText('$527.00').length).toBeGreaterThan(1);
    expect(screen.getByText('Clicked link')).toBeTruthy();
  });
  it('Shopify top-up redirects to the confirmation URL', async () => {
    base();
    const go = vi.fn();
    renderInShell(<WalletPage navigate={go} />);
    fireEvent.click(await screen.findByRole('button', { name: '$100' }));
    await waitFor(() => expect(go).toHaveBeenCalledWith('https://admin.shopify.com/charges/1'));
  });
  it('empty wallet: paused banner with debt', async () => {
    base({ currency: 'USD', balanceMinor: -1200, debtMinor: 1200, paused: true });
    renderInShell(<WalletPage />);
    expect(await screen.findByText(/paused until you top up.*Debt \$12\.00/)).toBeTruthy();
  });
});

describe('Lift is always the last 30 days', () => {
  const lift = {
    absolute: 0.18,
    ci95: [0.06, 0.26],
    significant: true,
    insufficientData: false,
    treatedRate: 0.3,
    holdoutRate: 0.12,
  };
  it('Wallet shows the 30-day lift, labelled', async () => {
    mockApi([
      ['/billing/wallet', { currency: 'USD', balanceMinor: 52700, debtMinor: 0, paused: false }],
      ['/overview', { kpis: { runwayDays: 9 }, lift }],
      ['/billing/credits', page([])],
      ['/billing/ledger', page([])],
    ]);
    renderInShell(<WalletPage />);
    expect(await screen.findByText('Is it working? · last 30 days')).toBeTruthy();
    expect(screen.getByText('+18 pts')).toBeTruthy();
  });
  it('Incrementality defaults to 30 days when the URL has no range', async () => {
    // typed with the shared contract, so a shape change fails typecheck, not at render
    const rep: IncrementalityReport = {
      from: '2026-04-01T00:00:00.000Z',
      to: '2026-05-01T00:00:00.000Z',
      method: 'holdout',
      treated: { journeys: 100, converted: 30, rate: 0.3, ci95: [0.22, 0.39] },
      holdout: { journeys: 20, converted: 2, rate: 0.1, ci95: [0.03, 0.3] },
      lift: { absolute: 0.2, relative: 2, ci95: [0.05, 0.35], pValue: 0.01 },
      revenue: {
        currency: 'USD',
        treatedPerJourneyMinor: 2000,
        holdoutPerJourneyMinor: 1000,
        incrementalMinor: 100000,
        feesBilledMinor: 15000,
        unconvertedOrders: 0,
      },
      significant: true,
      insufficientData: false,
      excludedOpenWindows: 0,
    };
    const { calls } = mockApi([
      ['/reports/incrementality/series', { points: [] }],
      ['/reports/incrementality?', rep],
    ]);
    resetNav('/app/incrementality');
    renderInShell(<IncrementalityPage />);
    await waitFor(() => expect(calls.some((c) => c.url.includes('from='))).toBe(true));
    expect(calls.filter((c) => c.url.startsWith('/reports/incrementality/series')).length).toBe(1); // one request for the chart
    const u = new URL(calls.find((c) => c.url.includes('from='))!.url, 'http://x');
    const days =
      (Date.parse(u.searchParams.get('to')!) - Date.parse(u.searchParams.get('from')!)) /
      86_400_000;
    expect(Math.round(days)).toBe(30);
    // the report renders (the mock follows the shared contract)
    expect(await screen.findByText(/\$1,000 in\s+extra sales/)).toBeTruthy();
  });
});

describe('Integrations', () => {
  const routes = (): Parameters<typeof mockApi>[0] => [
    ['/integrations/webhook-keys', { keyId: 'wk_1', secret: 'whsec_once' }],
    ['/integrations/shopify/webhooks/retry', { ok: true }],
    [
      '/integrations/shopify/install',
      { authorizeUrl: 'https://acme.myshopify.com/admin/oauth/authorize?x=1' },
    ],
    [
      '/integrations',
      {
        shopify: [
          {
            shopDomain: 'brickell.myshopify.com',
            installedAt: '2026-11-01T00:00:00Z',
            uninstalledAt: null,
            webhooksRegistered: false,
            needsReauth: false,
            webhookTopics: [
              {
                topic: 'CHECKOUTS_CREATE',
                ok: false,
                error: 'HTTP 403: {"errors":"Access denied"}',
                at: '2026-11-01T00:00:00Z',
              },
              { topic: 'ORDERS_PAID', ok: true, error: null, at: '2026-11-01T00:00:00Z' },
            ],
          },
        ],
        webhookKeys: [],
      },
    ],
    [/\/ingestion\/events\/.*\/replay/, () => json(202, { status: 'pending' })],
    [
      '/ingestion/events',
      page(
        [
          {
            id: 'e1',
            source: 'shopify',
            topic: 'checkouts/update',
            status: 'failed',
            attempts: 5,
            lastError: 'store API timed out (HTTP 503) on all 5 attempts; safe to replay',
            receivedAt: '2026-12-01T10:00:00Z',
            processedAt: null,
          },
        ],
        { counts: { all: 10, failed: 1 } },
      ),
    ],
  ];
  it('failed events explain why and replay; the demo cannot connect a store', async () => {
    const { calls } = mockApi(routes());
    renderInShell(<IntegrationsPage />);
    expect(await screen.findByText(/safe to replay/, { selector: 'span' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Replay' }));
    await waitFor(() =>
      expect(calls.some((c) => c.url === '/ingestion/events/e1/replay')).toBe(true),
    );
    // connected: per-topic status with Shopify's real error, Reconnect instead of the form
    expect(screen.getByText('HTTP 403: {"errors":"Access denied"}')).toBeTruthy();
    expect(screen.getByText('1 of 2 webhooks failing')).toBeTruthy();
    expect(screen.queryByLabelText('Shop domain')).toBeNull();
    expect((screen.getByRole('button', { name: 'Reconnect' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      (screen.getByRole('button', { name: 'Retry webhook setup' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
  it('create key shows the secret exactly once; connect navigates (non-demo)', async () => {
    mockApi(routes());
    const go = vi.fn();
    renderInShell(<IntegrationsPage navigate={go} />, {
      me: { ...ME, user: { ...ME.user, isDemo: false } },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Create key' }));
    expect(await screen.findByText('whsec_once')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry webhook setup' }));
    expect(await screen.findByText('All webhooks are set up.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    await waitFor(() =>
      expect(go).toHaveBeenCalledWith(expect.stringContaining('oauth/authorize')),
    );
  });
  it('a store whose refresh token was refused shows "Reconnect needed" with Reconnect as the action', async () => {
    const r = routes().map((x) =>
      x[0] === '/integrations'
        ? ([
            '/integrations',
            {
              ...(x[1] as { shopify: object[] }),
              shopify: [{ ...(x[1] as { shopify: object[] }).shopify[0], needsReauth: true }],
            },
          ] as typeof x)
        : x,
    );
    mockApi(r);
    renderInShell(<IntegrationsPage navigate={vi.fn()} />, {
      me: { ...ME, user: { ...ME.user, isDemo: false } },
    });
    expect(await screen.findByText('Reconnect needed')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry webhook setup' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Reconnect' }).className).toContain('btn-primary');
  });
  it('with no connected store, the connect form is shown and navigates', async () => {
    const r = routes().map((x) =>
      x[0] === '/integrations'
        ? (['/integrations', { ...(x[1] as object), shopify: [] }] as typeof x)
        : x,
    );
    mockApi(r);
    const go = vi.fn();
    renderInShell(<IntegrationsPage navigate={go} />, {
      me: { ...ME, user: { ...ME.user, isDemo: false } },
    });
    fireEvent.change(await screen.findByLabelText('Shop domain'), {
      target: { value: 'acme.myshopify.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Connect Shopify' }));
    await waitFor(() =>
      expect(go).toHaveBeenCalledWith(expect.stringContaining('oauth/authorize')),
    );
  });
});

describe('Settings in the demo account', () => {
  it('shows the lock message and disables saving', async () => {
    mockApi([
      [
        '/settings/journey',
        {
          sms1DelayMin: 30,
          voiceDelayMin: 120,
          sms2DelayMin: 1440,
          journeyTtlMin: 4320,
          discountPercent: 10,
          holdoutPercent: 10,
          simulatedMode: true,
          humanThresholdMinor: 12000,
        },
      ],
      ['/settings/billing', { feePercent: 15 }],
      [
        '/settings/voice-attestation',
        {
          attested: true,
          attestedAt: '2026-11-01T00:00:00Z',
          statementVersion: 'v1',
          statement: 'I confirm shoppers agreed to calls.',
        },
      ],
    ]);
    renderInShell(<SettingsPage />);
    expect(await screen.findByText(/turned off in the demo store/)).toBeTruthy();
    expect(
      ((await screen.findByRole('button', { name: 'Save settings' })) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect((screen.getByLabelText('First text after (minutes)') as HTMLInputElement).value).toBe(
      '30',
    );
    expect(
      (screen.getByLabelText('Second text with a code after (hours)') as HTMLInputElement).value,
    ).toBe('24');
  });
});

describe('Operator console', () => {
  const merchants = page(
    [
      {
        tenantId: '00000000-0000-0000-0000-0000000000aa',
        name: 'Brickell Bike Supply',
        isDemo: true,
        journeys: 900,
        contacted: 600,
        recovered: 200,
        treatedRate: 0.25,
        holdoutRate: 0.08,
        recoveredRevenueMinor: 2_000_000,
        feesMinor: 300_000,
        walletMinor: 52_700,
        currency: 'USD',
      },
    ],
    {
      days: 30,
      totals: {
        merchants: 1,
        journeys: 900,
        recovered: 200,
        recoveredRevenueMinor: 2_000_000,
        feesMinor: 300_000,
        currency: 'USD',
      },
    },
  );
  it('asks why before showing any merchant data, then searches server-side with the reason', async () => {
    const { calls } = mockApi([['/platform/merchants', merchants]]);
    renderInShell(<OperatorPage />, { operator: true });
    const show = screen.getByRole('button', { name: 'Show merchants' }) as HTMLButtonElement;
    expect(show.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Why are you looking/), {
      target: { value: 'weekly review' },
    });
    fireEvent.click(show);
    expect((await screen.findAllByText('$20,000')).length).toBeGreaterThan(1);
    expect(calls[0]!.url).toContain('reason=weekly+review');
    fireEvent.change(screen.getByLabelText('Search stores'), { target: { value: 'Brick' } });
    await waitFor(() => expect(calls.some((c) => c.url.includes('q=Brick'))).toBe(true));
  });
  it('reset demo store posts the reason and shows progress then success', async () => {
    let release!: () => void;
    const { calls } = mockApi([
      [
        '/platform/demo/reset',
        () => new Promise((r) => (release = () => r(json(200, { status: 'reset' })))),
      ],
    ]);
    renderInShell(<OperatorPage />, { operator: true });
    fireEvent.change(screen.getByLabelText(/Why are you looking/), {
      target: { value: 'support ticket 42' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Reset demo store' }));
    expect(await screen.findByRole('button', { name: /Resetting the demo store/ })).toBeTruthy();
    release();
    expect(await screen.findByText('Demo store reset to its seeded state.')).toBeTruthy();
    expect(calls[0]!.body).toEqual({ reason: 'support ticket 42' });
  });
});
