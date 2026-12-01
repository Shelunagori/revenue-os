'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type {
  CreateWebhookKeyResponse,
  IntegrationsResponse,
  ShopifyInstallResponse,
  WebhookEventsResponse,
} from '@revenue-os/shared';
import { api, ApiError } from '../lib/api';

const STATUS_STYLE: Record<string, string> = {
  processed: 'bg-emerald-50 text-emerald-700',
  pending: 'bg-amber-50 text-amber-700',
  ignored: 'bg-slate-100 text-slate-600',
  failed: 'bg-red-50 text-red-700',
};

export function IntegrationsPanel({
  navigate = (url: string) => window.location.assign(url),
}: {
  navigate?: (url: string) => void;
}) {
  const [data, setData] = useState<IntegrationsResponse | null>(null);
  const [events, setEvents] = useState<WebhookEventsResponse['events']>([]);
  const [shop, setShop] = useState('');
  const [newKey, setNewKey] = useState<CreateWebhookKeyResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [i, e] = await Promise.all([
      api<IntegrationsResponse>('/integrations'),
      api<WebhookEventsResponse>('/ingestion/events?limit=20'),
    ]);
    setData(i);
    setEvents(e.events);
  }, []);

  useEffect(() => {
    load().catch((e) => setError(e instanceof ApiError ? e.message : 'Failed to load'));
  }, [load]);

  async function connect(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const r = await api<ShopifyInstallResponse>('/integrations/shopify/install', {
        method: 'POST',
        body: JSON.stringify({ shop: shop.trim() }),
      });
      navigate(r.authorizeUrl);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not start Shopify install');
    }
  }

  async function createKey() {
    setError(null);
    try {
      setNewKey(
        await api<CreateWebhookKeyResponse>('/integrations/webhook-keys', {
          method: 'POST',
          body: '{}',
        }),
      );
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create key');
    }
  }

  return (
    <section className="mt-10 grid gap-6 lg:grid-cols-2">
      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <h2 className="font-semibold">Shopify</h2>
        <ul className="mt-3 space-y-1 text-sm">
          {data?.shopify.map((s) => (
            <li key={s.shopDomain} className="flex justify-between">
              <span>{s.shopDomain}</span>
              <span className="text-slate-500">
                {s.uninstalledAt
                  ? 'uninstalled'
                  : s.webhooksRegistered
                    ? 'connected'
                    : 'webhooks pending'}
              </span>
            </li>
          ))}
        </ul>
        <form onSubmit={connect} className="mt-4 flex gap-2">
          <label className="sr-only" htmlFor="shop">
            Shop domain
          </label>
          <input
            id="shop"
            value={shop}
            onChange={(e) => setShop(e.target.value)}
            placeholder="your-store.myshopify.com"
            className="flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
          />
          <button className="rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500">
            Connect Shopify
          </button>
        </form>
      </div>

      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <h2 className="font-semibold">Generic webhook keys</h2>
        <ul className="mt-3 space-y-1 text-sm">
          {data?.webhookKeys.map((k) => (
            <li key={k.keyId} className="flex justify-between font-mono">
              <span>{k.keyId}</span>
              <span className="text-slate-500">{k.revokedAt ? 'revoked' : 'active'}</span>
            </li>
          ))}
        </ul>
        {newKey && (
          <div className="mt-3 rounded-lg bg-amber-50 p-3 text-sm">
            <p className="font-medium">
              Signing secret for {newKey.keyId}. It will not be shown again:
            </p>
            <code className="mt-1 block break-all">{newKey.secret}</code>
          </div>
        )}
        <button
          onClick={createKey}
          className="mt-4 rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-medium hover:bg-slate-50"
        >
          Create webhook key
        </button>
      </div>

      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200 lg:col-span-2">
        <h2 className="font-semibold">Recent webhook events</h2>
        <table className="mt-3 w-full text-left text-sm">
          <thead className="text-slate-500">
            <tr>
              <th className="py-1">Received</th>
              <th>Source</th>
              <th>Topic</th>
              <th>Status</th>
              <th>Attempts</th>
            </tr>
          </thead>
          <tbody>
            {events.map((e) => (
              <tr key={e.id} className="border-t border-slate-100" title={e.lastError ?? undefined}>
                <td className="py-1">{new Date(e.receivedAt).toLocaleString()}</td>
                <td>{e.source}</td>
                <td className="font-mono">{e.topic}</td>
                <td>
                  <span className={`rounded px-1.5 py-0.5 text-xs ${STATUS_STYLE[e.status] ?? ''}`}>
                    {e.status}
                  </span>
                </td>
                <td>{e.attempts}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {error && (
        <p role="alert" className="text-sm text-red-600 lg:col-span-2">
          {error}
        </p>
      )}
    </section>
  );
}
