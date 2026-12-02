'use client';

import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Cell,
  Line,
  ReferenceArea,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { CircleDollarSign, ShoppingBag, TrendingUp, Wallet } from 'lucide-react';
import { money, percent, points } from '../lib/format';
import { Icon } from './ui';

export interface Overview {
  currency: string;
  recoveredThisWeekMinor: number;
  recoveredPrevWeekMinor: number;
  recoveredOrdersThisWeek: number;
  feesThisWeekMinor: number;
  wallet: { currency: string; balanceMinor: number; debtMinor: number; paused: boolean };
  daily: { date: string; recoveredMinor: number; feesMinor: number; orders: number }[];
  funnel: {
    journeys: number;
    contacted: number;
    clicked: number;
    recovered: number;
    viaLink: number;
    viaCode: number;
    viaCall: number;
  };
  lift: {
    absolute: number | null;
    ci95: [number, number] | null;
    significant: boolean;
    insufficientData: boolean;
    treatedRate: number | null;
    holdoutRate: number | null;
  };
}

function change(cur: number, prev: number) {
  if (!prev) return null;
  const d = (cur - prev) / prev;
  return `${d >= 0 ? 'Up' : 'Down'} ${Math.abs(Math.round(d * 100))}% from last week`;
}

/** Shoppers have 72 hours to buy, so the newest days are still filling in. */
export const MATURING_DAYS = 3;

/**
 * "Still maturing", right-aligned to the shaded band's right edge: on a phone the band
 * is only ~3 bars wide, so a centred label would be clipped; this one grows leftwards.
 */
function MaturingLabel(props: { viewBox?: { x?: number; y?: number; width?: number } }) {
  const { x = 0, y = 0, width = 0 } = props.viewBox ?? {};
  return (
    <text x={x + width - 4} y={y + 14} textAnchor="end" fill="#5e6e66" fontSize={12}>
      Still maturing
    </text>
  );
}

/** Daily bars + trailing 7-day average: honest about each day, no invented curves. */
export function withMovingAverage(daily: Overview['daily'], window = 7) {
  return daily.map((d, i) => {
    const from = Math.max(0, i - window + 1);
    const slice = daily.slice(from, i + 1);
    return {
      date: d.date,
      recovered: d.recoveredMinor / 100,
      avg7:
        i + 1 >= window
          ? Math.round(slice.reduce((s, x) => s + x.recoveredMinor, 0) / slice.length) / 100
          : null,
    };
  });
}

function Kpi({
  icon,
  label,
  value,
  note,
}: {
  icon: Parameters<typeof Icon>[0]['of'];
  label: string;
  value: string;
  note?: string;
}) {
  return (
    <div className="card p-4">
      <p className="flex items-center gap-2 text-sm text-sage">
        <Icon of={icon} className="h-4 w-4 text-moss" />
        {label}
      </p>
      <p className="mt-1 font-display text-2xl font-semibold text-pine tabular-nums">{value}</p>
      {note && <p className="mt-0.5 text-xs text-sage">{note}</p>}
    </div>
  );
}

export function OverviewView({ data }: { data: Overview }) {
  const c = data.currency;
  const delta = change(data.recoveredThisWeekMinor, data.recoveredPrevWeekMinor);
  const f = data.funnel;
  // Every step is a subset of the one above it; orders that came through a code or a
  // call (without a link click) are listed separately, so the funnel never goes up.
  const steps: [string, number][] = [
    ['Abandoned carts we worked', f.journeys],
    ['Got a text or call', f.contacted],
    ['Clicked the recovery link', f.clicked],
    ['Bought after clicking', f.viaLink],
  ];
  const lift = data.lift;
  const max = Math.max(1, f.journeys);
  return (
    <div>
      <p className="page-title">Recovered this week</p>
      <p className="headline-num mt-1">{money(data.recoveredThisWeekMinor, c, { whole: true })}</p>
      <p className="mt-2 text-sage">
        {delta ? `${delta}. ` : ''}Our share: {money(data.feesThisWeekMinor, c)}.
      </p>

      <div className="mt-8 grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Kpi
          icon={CircleDollarSign}
          label="Recovered"
          value={money(data.recoveredThisWeekMinor, c, { whole: true })}
          note="this week"
        />
        <Kpi
          icon={ShoppingBag}
          label="Orders"
          value={data.recoveredOrdersThisWeek.toLocaleString('en-US')}
          note="this week"
        />
        <Kpi
          icon={TrendingUp}
          label="Lift vs holdout"
          value={
            lift.insufficientData || lift.absolute === null
              ? '—'
              : `${lift.absolute >= 0 ? '+' : '−'}${points(lift.absolute)}`
          }
          note="last 30 days"
        />
        <Kpi
          icon={Wallet}
          label="Wallet"
          value={money(data.wallet.balanceMinor, data.wallet.currency, { whole: true })}
          note={data.wallet.paused ? 'paused: top up' : 'available'}
        />
      </div>

      <section className="card mt-6">
        <h2 className="section-title">Last 30 days</h2>
        <p className="mt-1 text-sm text-sage">
          Recovered revenue per day, with the 7-day average. The last {MATURING_DAYS} days are still
          maturing: shoppers have 72 hours to buy.
        </p>
        <div
          className="mt-4 h-56 w-full"
          role="img"
          aria-label="Recovered revenue per day, last 30 days"
        >
          <ResponsiveContainer>
            <ComposedChart
              data={withMovingAverage(data.daily)}
              margin={{ left: 0, right: 8, top: 8 }}
            >
              <CartesianGrid stroke="#dfe7e2" vertical={false} />
              <XAxis
                dataKey="date"
                tickFormatter={(d: string) => d.slice(5)}
                tick={{ fill: '#5e6e66', fontSize: 12 }}
                tickLine={false}
                axisLine={false}
                minTickGap={24}
              />
              <YAxis
                tickFormatter={(v: number) => money(v * 100, c, { whole: true })}
                tick={{ fill: '#5e6e66', fontSize: 12 }}
                tickLine={false}
                axisLine={false}
                width={72}
              />
              <Tooltip
                formatter={(v: number, name: string) => [
                  money(v * 100, c),
                  name === 'avg7' ? '7-day average' : 'Recovered',
                ]}
                labelStyle={{ color: '#0e3b2e' }}
                cursor={{ fill: '#f2f6f3' }}
              />
              {data.daily.length > MATURING_DAYS && (
                <ReferenceArea
                  x1={data.daily[data.daily.length - MATURING_DAYS]!.date}
                  x2={data.daily[data.daily.length - 1]!.date}
                  fill="#f2f6f3"
                  fillOpacity={1}
                  ifOverflow="extendDomain"
                  label={MaturingLabel}
                />
              )}
              <Bar dataKey="recovered" radius={[3, 3, 0, 0]} maxBarSize={18}>
                {data.daily.map((d, i) => (
                  <Cell
                    key={d.date}
                    fill={i >= data.daily.length - MATURING_DAYS ? '#dbe9e0' : '#bfdccb'}
                  />
                ))}
              </Bar>
              <Line
                type="linear"
                dataKey="avg7"
                stroke="#0e3b2e"
                strokeWidth={2}
                dot={false}
                connectNulls={false}
                isAnimationActive={false}
              />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      </section>

      <section className="mt-6 grid gap-6 md:grid-cols-2">
        <div className="card">
          <h2 className="section-title">From cart to order</h2>
          <ol className="mt-4 space-y-3">
            {steps.map(([label, n]) => (
              <li key={label}>
                <div className="flex justify-between text-sm">
                  <span>{label}</span>
                  <span className="font-semibold tabular-nums">{n.toLocaleString('en-US')}</span>
                </div>
                <div className="mt-1 h-2 rounded-full bg-mist">
                  <div
                    className="h-2 rounded-full bg-moss"
                    style={{ width: `${(n / max) * 100}%` }}
                  />
                </div>
              </li>
            ))}
          </ol>
          <p className="mt-4 border-t border-line pt-3 text-sm text-sage">
            Also bought: <span className="font-semibold text-ink">{f.viaCode}</span> with our code
            and <span className="font-semibold text-ink">{f.viaCall}</span> after our call, without
            clicking. {f.recovered.toLocaleString('en-US')} recovered orders in total.
          </p>
        </div>
        <div className="card">
          <h2 className="section-title">Would they have bought anyway?</h2>
          {data.lift.insufficientData || data.lift.absolute === null ? (
            <p className="mt-4 text-sage">
              Not enough holdout data yet. 1 in 10 shoppers is never contacted so we can measure
              this; give it a few more weeks.
            </p>
          ) : (
            <>
              <p className="mt-4">
                Shoppers we contacted bought {points(data.lift.absolute)}{' '}
                {data.lift.absolute >= 0 ? 'more' : 'less'} often than the 1 in 10 we left alone (
                {percent(data.lift.treatedRate)} vs {percent(data.lift.holdoutRate)}).
              </p>
              {data.lift.ci95 && (
                <p className="mt-2 text-sm text-sage">
                  95% confidence: between {Math.round(data.lift.ci95[0] * 100)} and{' '}
                  {Math.round(data.lift.ci95[1] * 100)} points.{' '}
                  {data.lift.significant
                    ? 'This is a real effect, not chance.'
                    : 'This could still be chance.'}
                </p>
              )}
            </>
          )}
          {data.wallet.paused && (
            <p className="mt-6 text-sm text-alert">New contacts are paused. Top up in Billing.</p>
          )}
        </div>
      </section>
    </div>
  );
}
