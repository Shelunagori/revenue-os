import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IntegrationsPanel } from '../components/IntegrationsPanel';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const integrations = {
  shopify: [
    {
      shopDomain: 'acme.myshopify.com',
      installedAt: '2026-12-01T00:00:00Z',
      uninstalledAt: null,
      webhooksRegistered: true,
    },
  ],
  webhookKeys: [
    { keyId: 'whk_abc', label: 'store', createdAt: '2026-12-01T00:00:00Z', revokedAt: null },
  ],
};
const events = {
  events: [
    {
      id: '00000000-0000-0000-0000-000000000001',
      source: 'shopify',
      topic: 'checkouts/create',
      status: 'failed',
      attempts: 5,
      lastError: 'boom',
      receivedAt: '2026-12-01T00:00:00Z',
      processedAt: null,
    },
  ],
};

function route(over: Record<string, () => Response> = {}) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    const key = `${init?.method ?? 'GET'} ${url}`;
    if (over[key]) return over[key]!();
    if (url.endsWith('/integrations')) return json(200, integrations);
    if (url.includes('/ingestion/events')) return json(200, events);
    return json(404, {});
  });
}

beforeEach(() => vi.restoreAllMocks());

describe('IntegrationsPanel', () => {
  it('lists connected shops, keys and recent events with status', async () => {
    route();
    render(<IntegrationsPanel />);
    expect(await screen.findByText('acme.myshopify.com')).toBeTruthy();
    expect(screen.getByText('whk_abc')).toBeTruthy();
    expect(screen.getByText('checkouts/create')).toBeTruthy();
    expect(screen.getByText('failed')).toBeTruthy();
  });

  it('connect Shopify: posts the shop and navigates to the authorize URL', async () => {
    const fetchSpy = route({
      'POST /api/v1/integrations/shopify/install': () =>
        json(200, { authorizeUrl: 'https://new.myshopify.com/admin/oauth/authorize?x=1' }),
    });
    const navigate = vi.fn();
    render(<IntegrationsPanel navigate={navigate} />);
    await screen.findByText('acme.myshopify.com');
    fireEvent.change(screen.getByLabelText(/shop domain/i), {
      target: { value: 'new.myshopify.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: /connect shopify/i }));
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('https://new.myshopify.com/admin/oauth/authorize?x=1'),
    );
    const call = fetchSpy.mock.calls.find(
      ([u, i]) => String(u).endsWith('/shopify/install') && i?.method === 'POST',
    )!;
    expect(JSON.parse(String(call[1]!.body))).toEqual({ shop: 'new.myshopify.com' });
  });

  it('create key: shows the secret exactly once', async () => {
    route({
      'POST /api/v1/integrations/webhook-keys': () =>
        json(201, { keyId: 'whk_new', secret: 'whsec_shown_once', label: '' }),
    });
    render(<IntegrationsPanel />);
    await screen.findByText('acme.myshopify.com');
    fireEvent.click(screen.getByRole('button', { name: /create webhook key/i }));
    expect(await screen.findByText('whsec_shown_once')).toBeTruthy();
    expect(screen.getByText(/will not be shown again/i)).toBeTruthy();
  });
});

describe('IntegrationsPanel ops', () => {
  it('replays a failed event, and disables connecting in the demo account', async () => {
    const f = route({
      'POST /api/v1/ingestion/events/00000000-0000-0000-0000-000000000001/replay': () =>
        json(202, { status: 'pending' }),
    });
    render(<IntegrationsPanel isDemo />);
    fireEvent.click(await screen.findByRole('button', { name: 'Replay' }));
    await waitFor(() =>
      expect(
        f.mock.calls.some(([u, i]) => String(u).endsWith('/replay') && i?.method === 'POST'),
      ).toBe(true),
    );
    expect(
      (screen.getByRole('button', { name: /connect shopify/i }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});
