'use client';

import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { money, percent, points } from '../lib/format';

export interface Overview {
  currency: string;
  recoveredThisWeekMinor: number;
  recoveredPrevWeekMinor: number;
  recoveredOrdersThisWeek: number;
  feesThisWeekMinor: number;
  wallet: { currency: string; balanceMinor: number; debtMinor: number; paused: boolean };
  daily: { date: string; recoveredMinor: number; feesMinor: number; orders: number }[];
  funnel: { journeys: number; contacted: number; clicked: number; recovered: number };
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

export function OverviewView({ data }: { data: Overview }) {
  const c = data.currency;
  const delta = change(data.recoveredThisWeekMinor, data.recoveredPrevWeekMinor);
  const f = data.funnel;
  const steps: [string, number][] = [
    ['Abandoned carts we worked', f.journeys],
    ['Got a text or call', f.contacted],
    ['Clicked the recovery link', f.clicked],
    ['Bought after our link, code or call', f.recovered],
  ];
  const max = Math.max(1, f.journeys);
  return (
    <div>
      <p className="page-title">Recovered this week</p>
      <p className="headline-num mt-1">{money(data.recoveredThisWeekMinor, c, { whole: true })}</p>
      <p className="mt-2 text-sage">
        {data.recoveredOrdersThisWeek} orders{delta ? `. ${delta}.` : '.'} Our share:{' '}
        {money(data.feesThisWeekMinor, c)}.
      </p>

      <section className="section">
        <h2 className="section-title">Last 30 days</h2>
        <div
          className="mt-4 h-56 w-full"
          role="img"
          aria-label="Recovered revenue per day, last 30 days"
        >
          <ResponsiveContainer>
            <AreaChart
              data={data.daily.map((d) => ({ ...d, recovered: d.recoveredMinor / 100 }))}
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
                formatter={(v: number) => [money(v * 100, c), 'Recovered']}
                labelStyle={{ color: '#0e3b2e' }}
              />
              <Area
                type="monotone"
                dataKey="recovered"
                stroke="#2f7a55"
                strokeWidth={2}
                fill="#e3f0e8"
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </section>

      <section className="section grid gap-10 md:grid-cols-2">
        <div>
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
        </div>
        <div>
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
          <p className="mt-6 text-sm">
            Wallet:{' '}
            <span className="font-semibold">
              {money(data.wallet.balanceMinor, data.wallet.currency)}
            </span>
            {data.wallet.paused && (
              <span className="ml-2 text-alert">New contacts are paused. Top up in Billing.</span>
            )}
          </p>
        </div>
      </section>
    </div>
  );
}
