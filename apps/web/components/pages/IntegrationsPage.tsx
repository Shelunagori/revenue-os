'use client';

import { useSearchParams } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import type {
  CreateWebhookKeyResponse,
  IntegrationsResponse,
  ShopifyInstallResponse,
  WebhookEventsResponse,
} from '@revenue-os/shared';
import { api, ApiError } from '../../lib/api';
import { plural } from '../../lib/format';
import { qs, useUrlState } from '../../lib/url-state';
import { useApi } from '../../lib/use-api';
import { DataTable, RowCard, usePaging, type Column } from '../kit/DataTable';
import { FilterChip } from '../kit/overlays';
import {
  Badge,
  Card,
  EmptyState,
  ErrorState,
  Skeleton,
  TableSkeleton,
  type Tone,
} from '../kit/primitives';
import { useShell } from '../shell/context';
import { Page } from '../shell/Page';

type Ev = WebhookEventsResponse['items'][number];
const EV_STATUS: Record<string, [string, Tone]> = {
  processed: ['Processed', 'green'],
  pending: ['Pending', 'amber'],
  ignored: ['Ignored', 'grey'],
  failed: ['Failed', 'red'],
};

export function IntegrationsPage({
  navigate = (u: string) => window.location.assign(u),
}: {
  navigate?: (u: string) => void;
}) {
  const { me } = useShell();
  const isDemo = !!me.user.isDemo;
  const params = useSearchParams();
  const url = useUrlState();
  const data = useApi<IntegrationsResponse>('/integrations');
  const [pr, setPr] = useState<WebhookEventsResponse | null>(null);
  const paging = usePaging(url, pr);
  const status = url.get('status');
  const events = useApi<WebhookEventsResponse>(
    `/ingestion/events${qs({ status, limit: paging.limit, cursor: paging.cursor })}`,
  );
  useEffect(() => setPr(events.data), [events.data]);
  const [shop, setShop] = useState('');
  const [newKey, setNewKey] = useState<CreateWebhookKeyResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const startInstall = async (domain: string) => {
    setError(null);
    try {
      const r = await api<ShopifyInstallResponse>('/integrations/shopify/install', {
        method: 'POST',
        body: JSON.stringify({ shop: domain.trim() }),
      });
      navigate(r.authorizeUrl);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not start Shopify install');
    }
  };
  const connect = (e: FormEvent) => {
    e.preventDefault();
    void startInstall(shop);
  };
  const [retrying, setRetrying] = useState(false);
  const retryWebhooks = async (domain: string) => {
    setError(null);
    setRetrying(true);
    try {
      const r = await api<{ ok: boolean }>('/integrations/shopify/webhooks/retry', {
        method: 'POST',
        body: JSON.stringify({ shop: domain }),
      });
      setNotice(
        r.ok ? 'All webhooks are set up.' : 'Some webhooks still fail. See the errors below.',
      );
      await data.reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not retry webhook setup');
    } finally {
      setRetrying(false);
    }
  };
  const replay = async (id: string) => {
    setError(null);
    try {
      await api(`/ingestion/events/${id}/replay`, { method: 'POST', body: '{}' });
      setNotice(
        'Replayed. The event is processing again; updates are versioned, so a replay never overwrites newer data.',
      );
      await events.reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not replay');
    }
  };
  const createKey = async () => {
    setError(null);
    try {
      setNewKey(
        await api<CreateWebhookKeyResponse>('/integrations/webhook-keys', {
          method: 'POST',
          body: '{}',
        }),
      );
      await data.reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create key');
    }
  };

  const columns: Column<Ev>[] = [
    {
      id: 'received',
      header: 'Received',
      meta: { className: 'text-fg-2' },
      cell: ({ row: { original: e } }) =>
        new Date(e.receivedAt).toLocaleString('en-US', {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        }),
    },
    {
      id: 'source',
      header: 'Source',
      cell: ({ row: { original: e } }) => (e.source === 'shopify' ? 'Shopify' : 'Webhook'),
    },
    {
      id: 'topic',
      header: 'Topic',
      cell: ({ row: { original: e } }) => <code className="text-sm">{e.topic}</code>,
    },
    {
      id: 'status',
      header: 'Status',
      cell: ({ row: { original: e } }) => (
        <Badge tone={EV_STATUS[e.status]![1]}>{EV_STATUS[e.status]![0]}</Badge>
      ),
    },
    {
      id: 'attempts',
      header: 'Attempts',
      meta: { align: 'right', hideBelow: 'md' },
      cell: ({ row: { original: e } }) => e.attempts,
    },
    {
      id: 'error',
      header: 'Why',
      meta: { hideBelow: 'lg', className: 'text-fg-2 max-w-72' },
      cell: ({ row: { original: e } }) => (
        <span className="block truncate" title={e.lastError ?? undefined}>
          {e.lastError ?? '—'}
        </span>
      ),
    },
    {
      id: 'act',
      header: () => <span className="sr-only">Action</span>,
      meta: { align: 'right' },
      cell: ({ row: { original: e } }) =>
        e.status === 'failed' ? (
          <button className="btn-secondary h-8" onClick={() => replay(e.id)}>
            Replay
          </button>
        ) : null,
    },
  ];

  const ev = events.data;
  return (
    <Page title="Integrations" range={false}>
      {params.get('shopify') === 'connected' && (
        <p className="mb-4 rounded-card bg-accent-soft p-3 text-accent-text">
          Your Shopify store is connected.
        </p>
      )}
      {params.get('shopify') === 'error' && (
        <p className="mb-4 rounded-card bg-warn-soft p-3 text-warn">
          Shopify did not connect ({params.get('reason') ?? 'unknown reason'}). Try again below.
        </p>
      )}
      {error && (
        <p role="alert" className="mb-4 rounded-card bg-danger-soft p-3 text-danger">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mb-4 rounded-card bg-accent-soft p-3 text-accent-text">
          {notice}
        </p>
      )}
      <div className="grid gap-5 lg:grid-cols-2">
        <Card title="Shopify">
          {!data.data ? (
            data.error ? (
              <ErrorState message={data.error} onRetry={data.reload} />
            ) : (
              <Skeleton className="h-16" />
            )
          ) : (
            <>
              {data.data.shopify.length === 0 ? (
                <p className="text-fg-2">No store connected yet.</p>
              ) : (
                <ul className="space-y-3">
                  {data.data.shopify.map((s) => {
                    const failed = s.webhookTopics.filter((t) => !t.ok);
                    return (
                      <li key={s.shopDomain} className="rounded-card border border-border">
                        <div className="flex items-center justify-between gap-3 px-4 py-3">
                          <span className="min-w-0 break-all font-medium text-fg">
                            {s.shopDomain}
                          </span>
                          {s.uninstalledAt ? (
                            <Badge tone="grey">Uninstalled</Badge>
                          ) : s.needsReauth ? (
                            <Badge tone="red">Reconnect needed</Badge>
                          ) : s.webhooksRegistered ? (
                            <Badge tone="green">Connected</Badge>
                          ) : (
                            <Badge tone="amber">
                              {failed.length} of {s.webhookTopics.length} webhooks failing
                            </Badge>
                          )}
                        </div>
                        {!s.uninstalledAt && (
                          <>
                            <ul className="divide-y divide-border border-t border-border text-sm">
                              {s.webhookTopics.map((t) => (
                                <li key={t.topic} className="px-4 py-2">
                                  <div className="flex items-center justify-between gap-3">
                                    <span className="font-mono text-fg-2">{t.topic}</span>
                                    {t.ok ? (
                                      <Badge tone="green">Working</Badge>
                                    ) : t.at ? (
                                      <Badge tone="red">Failed</Badge>
                                    ) : (
                                      <Badge tone="grey">Not set up</Badge>
                                    )}
                                  </div>
                                  {t.error && (
                                    <p className="mt-1 break-words text-danger">{t.error}</p>
                                  )}
                                </li>
                              ))}
                            </ul>
                            <div className="flex flex-wrap gap-2 border-t border-border px-4 py-3">
                              {s.needsReauth && (
                                <p className="w-full text-sm text-fg-2">
                                  Shopify stopped accepting our access for this store. Reconnect to
                                  restore orders, discounts and billing.
                                </p>
                              )}
                              {!s.webhooksRegistered && !s.needsReauth && (
                                <button
                                  className="btn-primary"
                                  disabled={isDemo || retrying}
                                  onClick={() => retryWebhooks(s.shopDomain)}
                                >
                                  {retrying ? 'Retrying…' : 'Retry webhook setup'}
                                </button>
                              )}
                              <button
                                className={s.needsReauth ? 'btn-primary' : 'btn-secondary'}
                                disabled={isDemo}
                                onClick={() => startInstall(s.shopDomain)}
                              >
                                Reconnect
                              </button>
                            </div>
                          </>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {!data.data.shopify.some((s) => !s.uninstalledAt) && (
                <form onSubmit={connect} className="mt-4 flex gap-2">
                  <label className="sr-only" htmlFor="shop">
                    Shop domain
                  </label>
                  <input
                    id="shop"
                    value={shop}
                    onChange={(e) => setShop(e.target.value)}
                    placeholder="your-store.myshopify.com"
                    className="field flex-1"
                  />
                  <button className="btn-primary" disabled={isDemo}>
                    Connect Shopify
                  </button>
                </form>
              )}
              {isDemo && (
                <p className="mt-2 text-sm text-fg-2">
                  Connecting is turned off in the demo store.
                </p>
              )}
            </>
          )}
        </Card>
        <Card
          title="Webhook keys"
          action={
            <button onClick={createKey} className="btn-secondary h-8">
              Create key
            </button>
          }
        >
          <p className="text-fg-2">
            For stores that are not on Shopify: sign each event with your key&apos;s secret.
          </p>
          <ul className="mt-3 divide-y divide-border rounded-card border border-border">
            {data.data?.webhookKeys.map((k) => (
              <li key={k.keyId} className="flex items-center justify-between px-4 py-3">
                <code className="text-sm text-fg">{k.keyId}</code>
                <Badge tone={k.revokedAt ? 'grey' : 'green'}>
                  {k.revokedAt ? 'Revoked' : 'Active'}
                </Badge>
              </li>
            ))}
            {data.data && data.data.webhookKeys.length === 0 && (
              <li className="px-4 py-3 text-fg-2">No keys yet.</li>
            )}
          </ul>
          {newKey && (
            <div className="mt-3 rounded-card bg-warn-soft p-3 text-warn">
              <p className="font-medium">
                Signing secret for {newKey.keyId}. It will not be shown again:
              </p>
              <code className="mt-1 block break-all text-fg">{newKey.secret}</code>
            </div>
          )}
        </Card>
      </div>
      <section className="mt-5" aria-label="Webhook events">
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <h2 className="section-title">Webhook events</h2>
          <FilterChip
            label="Status"
            value={status}
            options={Object.entries(EV_STATUS).map(([value, [label]]) => ({ value, label }))}
            onChange={(v) => url.set({ status: v })}
          />
          {ev && ev.counts.failed > 0 && (
            <span className="text-base text-fg-2">{ev.counts.failed} failed · replay is safe</span>
          )}
        </div>
        {events.error && !ev ? (
          <div className="card">
            <ErrorState message={events.error} onRetry={events.reload} />
          </div>
        ) : !ev ? (
          <div className="card">
            <TableSkeleton />
          </div>
        ) : ev.items.length === 0 ? (
          <div className="card">
            <EmptyState
              title="No events"
              body="Store events (carts, orders, refunds) show up here as they arrive."
            />
          </div>
        ) : (
          <DataTable
            label="Webhook events"
            columns={columns}
            rows={ev.items}
            getId={(e) => e.id}
            page={paging.info}
            loading={events.loading}
            mobileCard={(e) => (
              <RowCard
                title={<code className="text-sm">{e.topic}</code>}
                sub={`${e.source === 'shopify' ? 'Shopify' : 'Webhook'} · ${new Date(e.receivedAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} · ${plural(e.attempts, 'attempt')}`}
                badge={<Badge tone={EV_STATUS[e.status]![1]}>{EV_STATUS[e.status]![0]}</Badge>}
                meta={e.lastError ?? undefined}
                action={
                  e.status === 'failed' ? (
                    <button className="btn-secondary h-8" onClick={() => replay(e.id)}>
                      Replay
                    </button>
                  ) : undefined
                }
              />
            )}
          />
        )}
      </section>
    </Page>
  );
}
