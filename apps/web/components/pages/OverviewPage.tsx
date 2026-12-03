'use client';

import Link from 'next/link';
import { AlertTriangle, CreditCard, UserRound } from 'lucide-react';
import {
  Bar,
  CartesianGrid,
  Cell,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { OverviewResponse } from '@revenue-os/shared';
import { api, ApiError } from '../../lib/api';
import { ago, count, delta, downloadCsv, money, percent } from '../../lib/format';
import { useApi } from '../../lib/use-api';
import { useTokens } from '../../lib/use-tokens';
import { qs, useUrlState } from '../../lib/url-state';
import { useState } from 'react';
import { Meter, Sparkline } from '../kit/charts';
import { Badge, Card, ErrorState, Skeleton } from '../kit/primitives';
import { CHANNEL_LABEL } from '../kit/status';
import { LIFT_WINDOW_LABEL, LiftDetail, liftValue } from '../kit/Lift';
import { Page } from '../shell/Page';

const RANGE_WORDS: Record<string, string> = {
  today: 'yesterday',
  '7d': 'previous 7 days',
  '30d': 'previous 30 days',
  '90d': 'previous 90 days',
};

export function OverviewPage() {
  const url = useUrlState();
  const res = useApi<OverviewResponse>(`/overview${qs({ range: url.range })}`);
  const d = res.data;
  const exportCsv = () =>
    d &&
    downloadCsv(`overview-${url.range}.csv`, [
      ['date', 'recovered', 'orders', 'fees', 'still_maturing'],
      ...d.daily.map((x) => [
        x.date,
        (x.recoveredMinor / 100).toFixed(2),
        x.orders,
        (x.feesMinor / 100).toFixed(2),
        x.maturing ? 'yes' : 'no',
      ]),
    ]);

  return (
    <Page title="Overview" onExport={d ? exportCsv : undefined}>
      {res.error && !d ? (
        <div className="card">
          <ErrorState message={res.error} onRetry={res.reload} />
        </div>
      ) : (
        <div className="grid gap-5">
          <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-4">
            {d ? (
              <Kpis d={d} range={url.range} />
            ) : (
              Array.from({ length: 4 }, (_, i) => <KpiSkeleton key={i} />)
            )}
          </div>
          <div className="grid gap-5 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
            <Card title="Recovered revenue" action={<Legend />} pad={false}>
              <p className="px-5 text-base text-fg-2">Daily, last 30 days · line = 7-day average</p>
              <div className="h-72 px-2 pb-4 pt-2">
                {d ? <RevenueChart d={d} /> : <Skeleton className="m-4 h-60" />}
              </div>
            </Card>
            <Attention d={d} reload={res.reload} />
          </div>
          <div className="grid gap-5 lg:grid-cols-3">
            <Funnel d={d} />
            <Channels d={d} />
            <Activity d={d} />
          </div>
        </div>
      )}
    </Page>
  );
}

function Delta({ cur, prev }: { cur: number; prev: number }) {
  const x = delta(cur, prev);
  if (x === null) return null;
  const up = x >= 0;
  return (
    <span className={`chip ${up ? 'chip-green' : 'chip-red'} num`}>
      <span aria-hidden="true">{up ? '▲' : '▼'}</span>
      <span className="sr-only">{up ? 'up' : 'down'}</span> {Math.abs(Math.round(x * 100))}%
    </span>
  );
}

function KpiCard({
  label,
  value,
  extra,
  children,
}: {
  label: string;
  value: string;
  extra?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <section className="card flex flex-col p-5" aria-label={label}>
      <p className="text-base text-fg-2">{label}</p>
      <p className="mt-2 flex flex-wrap items-center gap-2">
        <span className="num text-xl font-semibold tracking-tight text-fg">{value}</span>
        {extra}
      </p>
      {children}
    </section>
  );
}

function KpiSkeleton() {
  return (
    <div className="card p-5">
      <Skeleton className="h-4 w-32" />
      <Skeleton className="mt-3 h-8 w-28" />
      <Skeleton className="mt-4 h-10 w-full" />
    </div>
  );
}

function Kpis({ d, range }: { d: OverviewResponse; range: string }) {
  const c = d.currency;
  const { revenue, orders, avgOrderMinor, runwayDays } = d.kpis;
  const lift = d.lift;
  return (
    <>
      <KpiCard
        label="Recovered revenue"
        value={money(revenue.value, c, { whole: true })}
        extra={<Delta cur={revenue.value} prev={revenue.prev} />}
      >
        <Sparkline values={revenue.spark} className="mt-3 h-10 w-full" />
        <p className="mt-2 text-base text-fg-2">
          vs {money(revenue.prev, c, { whole: true })} {RANGE_WORDS[range]}
        </p>
      </KpiCard>
      <KpiCard
        label="Recovered orders"
        value={count(orders.value)}
        extra={<Delta cur={orders.value} prev={orders.prev} />}
      >
        <Sparkline values={orders.spark} className="mt-3 h-10 w-full" />
        <p className="mt-2 text-base text-fg-2">Avg. order {money(avgOrderMinor, c)}</p>
      </KpiCard>
      <KpiCard label={`Incremental lift · ${LIFT_WINDOW_LABEL}`} value={liftValue(lift)}>
        <LiftDetail lift={lift} />
      </KpiCard>
      <KpiCard label="Wallet balance" value={money(d.wallet.balanceMinor, d.wallet.currency)}>
        <Meter value={runwayDays === null ? 1 : Math.min(1, runwayDays / 14)} />
        <p className="mt-3 text-base text-fg-2">
          {d.wallet.paused
            ? 'Contacts paused until you top up'
            : runwayDays === null
              ? 'No fees in the last 14 days'
              : `≈ ${runwayDays} days at current pace`}
          {' · '}
          <Link
            href="/app/wallet"
            className="font-medium text-accent-text underline underline-offset-2"
          >
            Top up
          </Link>
        </p>
      </KpiCard>
    </>
  );
}

function Legend() {
  return (
    <span className="flex items-center gap-4 text-base text-fg-2" aria-hidden="true">
      <span className="flex items-center gap-1.5">
        <span className="h-2.5 w-2.5 rounded-sm" style={{ background: 'var(--chart-bar)' }} />{' '}
        Revenue
      </span>
      <span className="flex items-center gap-1.5">
        <span className="h-2.5 w-2.5 rounded-sm" style={{ background: 'var(--chart-muted)' }} />{' '}
        Still maturing
      </span>
    </span>
  );
}

function RevenueChart({ d }: { d: OverviewResponse }) {
  const t = useTokens([
    'chart-bar',
    'chart-muted',
    'chart-line',
    'border',
    'text-3',
    'surface',
    'text',
  ] as const);
  const data = d.daily.map((x) => ({
    ...x,
    recovered: x.recoveredMinor / 100,
    avg: x.avg7Minor === null ? null : x.avg7Minor / 100,
  }));
  const fmtDay = (s: string) =>
    new Date(`${s}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const total = d.daily.reduce((s, x) => s + x.recoveredMinor, 0);
  return (
    <figure
      className="h-full"
      aria-label={`Daily recovered revenue, last 30 days, ${money(total, d.currency, { whole: true })} in total. The last 3 days are still maturing.`}
    >
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={data} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
          <CartesianGrid vertical={false} stroke={t.border} />
          <XAxis
            dataKey="date"
            tickFormatter={fmtDay}
            tickLine={false}
            axisLine={false}
            tick={{ fill: t['text-3'], fontSize: 12 }}
            interval={6}
          />
          <YAxis
            tickLine={false}
            axisLine={false}
            width={48}
            tick={{ fill: t['text-3'], fontSize: 12 }}
            tickFormatter={(v) => `$${v >= 1000 ? `${Math.round(v / 100) / 10}k` : v}`}
          />
          <Tooltip
            cursor={{ fill: t.border, opacity: 0.4 }}
            contentStyle={{
              background: t.surface,
              border: `1px solid ${t.border}`,
              borderRadius: 8,
              color: t.text,
              fontSize: 13,
            }}
            labelFormatter={(l) => fmtDay(String(l))}
            formatter={(v: number, k) => [
              money(Math.round(v * 100), d.currency),
              k === 'avg' ? '7-day average' : 'Recovered',
            ]}
          />
          <Bar dataKey="recovered" radius={[3, 3, 0, 0]} isAnimationActive={false}>
            {data.map((x) => (
              <Cell key={x.date} fill={x.maturing ? t['chart-muted'] : t['chart-bar']} />
            ))}
          </Bar>
          <Line
            dataKey="avg"
            stroke={t['chart-line']}
            strokeWidth={2}
            dot={false}
            connectNulls
            isAnimationActive={false}
          />
        </ComposedChart>
      </ResponsiveContainer>
    </figure>
  );
}

function Attention({ d, reload }: { d: OverviewResponse | null; reload: () => Promise<void> }) {
  const [msg, setMsg] = useState<string | null>(null);
  const replayAll = async () => {
    setMsg(null);
    try {
      const failed = await api<{ items: { id: string }[] }>(
        '/ingestion/events?status=failed&limit=50',
      );
      for (const e of failed.items)
        await api(`/ingestion/events/${e.id}/replay`, { method: 'POST', body: '{}' });
      setMsg(`Replayed ${failed.items.length}. They are processing now.`);
      await reload();
    } catch (e) {
      setMsg(e instanceof ApiError ? e.message : 'Replay failed');
    }
  };
  const items = d?.attention ?? [];
  return (
    <Card
      title="Needs attention"
      action={
        items.length ? (
          <Badge tone="amber" className="num">
            {items.length}
          </Badge>
        ) : null
      }
      pad={false}
    >
      {!d ? (
        <div className="space-y-4 p-5">
          <Skeleton className="h-10" />
          <Skeleton className="h-10" />
        </div>
      ) : items.length === 0 ? (
        <p className="px-5 py-8 text-center text-fg-2">All clear. Nothing needs you right now.</p>
      ) : (
        <ul className="mt-2 divide-y divide-border">
          {items.map((a) => (
            <li key={a.kind} className="flex items-center gap-3 px-5 py-4">
              {a.kind === 'closers' && (
                <>
                  <AttIcon tone="warn">
                    <UserRound className="h-4 w-4" />
                  </AttIcon>
                  <AttText
                    title={`${a.count} shopper${a.count === 1 ? '' : 's'} waiting for a closer`}
                    sub={
                      a.closingSoon
                        ? `${a.closingSoon} call window${a.closingSoon === 1 ? '' : 's'} close in under 6 h`
                        : 'Claim one to see the phone number'
                    }
                  />
                  <Link
                    href="/app/closers"
                    className="font-medium text-accent-text hover:underline"
                  >
                    Open
                  </Link>
                </>
              )}
              {a.kind === 'failed_webhooks' && (
                <>
                  <AttIcon>
                    <AlertTriangle className="h-4 w-4" />
                  </AttIcon>
                  <AttText
                    title={`${a.count} webhook event${a.count === 1 ? '' : 's'} failed`}
                    sub={`${a.topic} · retried ${a.attempts}×${a.lastError ? ` · ${a.lastError}` : ''}`}
                  />
                  <button
                    onClick={replayAll}
                    className="font-medium text-accent-text hover:underline"
                  >
                    Replay
                  </button>
                </>
              )}
              {a.kind === 'low_wallet' && (
                <>
                  <AttIcon>
                    <CreditCard className="h-4 w-4" />
                  </AttIcon>
                  <AttText
                    title={
                      a.balanceMinor <= 0
                        ? 'Wallet is empty'
                        : `Wallet covers ~${a.runwayDays} days`
                    }
                    sub="Contacts pause at $0"
                  />
                  <Link href="/app/wallet" className="font-medium text-accent-text hover:underline">
                    Top up
                  </Link>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {msg && (
        <p role="status" className="border-t border-border px-5 py-3 text-base text-fg-2">
          {msg}
        </p>
      )}
    </Card>
  );
}
const AttIcon = ({ children, tone }: { children: React.ReactNode; tone?: 'warn' }) => (
  <span
    aria-hidden="true"
    className={`grid h-9 w-9 shrink-0 place-items-center rounded-control ${tone === 'warn' ? 'bg-warn-soft text-warn' : 'bg-muted text-fg-2'}`}
  >
    {children}
  </span>
);
const AttText = ({ title, sub }: { title: string; sub: string }) => (
  <span className="min-w-0 flex-1">
    <span className="block font-medium text-fg">{title}</span>
    <span className="block truncate text-base text-fg-2" title={sub}>
      {sub}
    </span>
  </span>
);

function Funnel({ d }: { d: OverviewResponse | null }) {
  const f = d?.funnel;
  const rows = f
    ? [
        ['Abandoned carts worked', f.journeys],
        ['Reached by text or call', f.reached],
        ['Engaged (click or conversation)', f.engaged],
        ['Recovered orders', f.recovered],
      ]
    : [];
  return (
    <Card title="Recovery funnel">
      {!f ? (
        <Skeleton className="h-40" />
      ) : (
        <ul className="space-y-4">
          {rows.map(([label, n], i) => (
            <li key={label as string}>
              <p className="flex items-baseline justify-between gap-2">
                <span className="text-fg">{label}</span>
                <span className="num font-semibold text-fg">
                  {count(n as number)}
                  {i > 0 && (
                    <span className="ml-1.5 text-sm font-normal text-fg-2">
                      {percent(f.journeys ? (n as number) / f.journeys : 0)}
                    </span>
                  )}
                </span>
              </p>
              <Meter
                value={f.journeys ? (n as number) / f.journeys : 0}
                tone={i === 3 ? 'accent' : 'ink'}
              />
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function Channels({ d }: { d: OverviewResponse | null }) {
  return (
    <Card title="By channel">
      {!d ? (
        <Skeleton className="h-40" />
      ) : (
        <table className="w-full text-left">
          <thead>
            <tr className="text-sm text-fg-2">
              <th className="pb-2 font-medium">Channel</th>
              <th className="pb-2 text-right font-medium">Orders</th>
              <th className="pb-2 text-right font-medium">Revenue</th>
            </tr>
          </thead>
          <tbody>
            {d.channels.map((c) => (
              <tr key={c.channel}>
                <td className="py-2 text-fg">{CHANNEL_LABEL[c.channel]}</td>
                <td className="num py-2 text-right text-fg">{count(c.orders)}</td>
                <td className="num py-2 text-right font-semibold text-fg">
                  {money(c.revenueMinor, d.currency, { whole: true })}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

const ACT: Record<string, ['green' | 'blue' | 'amber' | 'grey', string]> = {
  recovered: ['green', 'Recovered'],
  clicked: ['blue', 'Clicked'],
  handoff: ['amber', 'Handoff'],
  opted_out: ['grey', 'Opt-out'],
  replied: ['blue', 'Replied'],
};
function Activity({ d }: { d: OverviewResponse | null }) {
  const line = (a: OverviewResponse['activity'][number]) => {
    const who = a.firstName ?? 'A shopper';
    switch (a.kind) {
      case 'recovered':
        return `${who} · ${money(a.amountMinor, d!.currency)}${a.via ? ` after ${a.via}` : ''}`;
      case 'clicked':
        return `${who} opened the cart link`;
      case 'handoff':
        return `${who} asked for a person`;
      case 'opted_out':
        return `${who} replied STOP`;
      default:
        return `${who} replied`;
    }
  };
  return (
    <Card
      title="Live activity"
      action={
        <span className="flex items-center gap-1.5 text-base font-medium text-accent-text">
          <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true" /> Live
        </span>
      }
      pad={false}
    >
      {!d ? (
        <div className="space-y-3 p-5">
          <Skeleton className="h-6" />
          <Skeleton className="h-6" />
        </div>
      ) : d.activity.length === 0 ? (
        <p className="px-5 py-8 text-center text-fg-2">
          No activity yet. New texts, clicks and orders show up here.
        </p>
      ) : (
        <ul className="mt-2 divide-y divide-border">
          {d.activity.slice(0, 6).map((a) => (
            <li key={a.id} className="flex items-center gap-3 px-5 py-3">
              <Badge tone={ACT[a.kind]![0]}>{ACT[a.kind]![1]}</Badge>
              <Link
                href={`/app/recovery?range=30d&open=${a.journeyId}`}
                className="min-w-0 flex-1 truncate text-fg hover:underline"
              >
                {line(a)}
              </Link>
              <span className="num text-sm text-fg-3">{ago(a.at)}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
