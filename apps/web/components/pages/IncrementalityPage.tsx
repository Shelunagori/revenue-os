'use client';

import {
  Area,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { IncrementalityReport, IncrementalitySeriesResponse } from '@revenue-os/shared';
import { count, money, percent } from '../../lib/format';
import { useUrlState } from '../../lib/url-state';
import { useApi } from '../../lib/use-api';
import { useTokens } from '../../lib/use-tokens';
import { CiBar } from '../kit/charts';
import { Card, ErrorState, Skeleton } from '../kit/primitives';
import { Page } from '../shell/Page';

const DAY = 86_400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const DAYS: Record<string, number> = { today: 1, '7d': 7, '30d': 30, '90d': 90 };

/** Treated vs holdout, lift with its CI, and the same lift over time (rolling 30 days, weekly). */
export function IncrementalityPage() {
  const url = useUrlState('30d');
  const to = new Date();
  const from = new Date(to.getTime() - (DAYS[url.range] ?? 30) * DAY);
  const res = useApi<IncrementalityReport>(
    `/reports/incrementality?from=${iso(from)}&to=${iso(to)}`,
  );
  const ser = useApi<IncrementalitySeriesResponse>('/reports/incrementality/series?weeks=8');
  const series =
    ser.data?.points.map((p) => ({
      week: new Date(`${p.to}T12:00:00Z`).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
      }),
      lift: p.lift === null ? null : p.lift * 100,
      lo: p.ci95 ? p.ci95[0] * 100 : null,
      hi: p.ci95 ? p.ci95[1] * 100 : null,
    })) ?? null;
  const r = res.data;
  const t = useTokens([
    'accent',
    'accent-soft',
    'border',
    'text-3',
    'surface',
    'text',
    'chart-line',
  ] as const);

  return (
    <Page defaultRange="30d" title="Incrementality">
      {res.error && !r ? (
        <div className="card">
          <ErrorState message={res.error} onRetry={res.reload} />
        </div>
      ) : (
        <div className="grid gap-5">
          <div className="grid gap-5 md:grid-cols-3">
            <Card title="Contacted shoppers">
              {r ? (
                <Arm rate={r.treated.rate} n={r.treated.journeys} conv={r.treated.converted} />
              ) : (
                <Skeleton className="h-16" />
              )}
            </Card>
            <Card title="Holdout (left alone)">
              {r ? (
                <Arm rate={r.holdout.rate} n={r.holdout.journeys} conv={r.holdout.converted} />
              ) : (
                <Skeleton className="h-16" />
              )}
            </Card>
            <Card title="Lift">
              {!r ? (
                <Skeleton className="h-16" />
              ) : r.insufficientData || r.lift.absolute === null ? (
                <p className="text-fg-2">
                  Not enough holdout shoppers in this range yet. Try 30 or 90 days.
                </p>
              ) : (
                <>
                  <p className="num text-xl font-semibold text-fg">
                    {r.lift.absolute >= 0 ? '+' : '−'}
                    {Math.round(Math.abs(r.lift.absolute) * 100)} pts
                  </p>
                  <CiBar estimate={r.lift.absolute} ci={r.lift.ci95} />
                  <p className="mt-3 text-fg-2">
                    {r.lift.ci95
                      ? `95% CI ${Math.round(r.lift.ci95[0] * 100)}–${Math.round(r.lift.ci95[1] * 100)} pts · `
                      : ''}
                    {r.significant ? 'a real effect, not chance' : 'could still be chance'}
                  </p>
                </>
              )}
            </Card>
          </div>
          <Card title="Lift over time" pad={false}>
            <p className="px-5 text-base text-fg-2">
              Rolling 30 days, measured weekly · band = 95% confidence
            </p>
            <div className="h-64 px-2 pb-4 pt-2">
              {!series ? (
                <Skeleton className="m-4 h-52" />
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <ComposedChart
                    data={series.map((s) => ({
                      ...s,
                      band: s.lo === null || s.hi === null ? null : [s.lo, s.hi],
                    }))}
                    margin={{ top: 8, right: 16, left: 4, bottom: 4 }}
                  >
                    <CartesianGrid vertical={false} stroke={t.border} />
                    <XAxis
                      dataKey="week"
                      tickLine={false}
                      axisLine={false}
                      tickMargin={10}
                      padding={{ left: 24, right: 12 }}
                      tick={{ fill: t['text-3'], fontSize: 12 }}
                    />
                    <YAxis
                      tickLine={false}
                      axisLine={false}
                      width={64}
                      tickMargin={6}
                      allowDecimals={false}
                      tick={{ fill: t['text-3'], fontSize: 12 }}
                      tickFormatter={(v: number) => `${v < 0 ? '−' : ''}${Math.abs(v)} pts`}
                    />
                    <Tooltip
                      contentStyle={{
                        background: t.surface,
                        border: `1px solid ${t.border}`,
                        borderRadius: 8,
                        color: t.text,
                        fontSize: 13,
                      }}
                      formatter={(v: unknown, k) =>
                        k === 'band' && Array.isArray(v)
                          ? [`${Math.round(v[0])}–${Math.round(v[1])} pts`, '95% CI']
                          : [`${Math.round(Number(v))} pts`, 'Lift']
                      }
                    />
                    <Area
                      dataKey="band"
                      stroke="none"
                      fill={t.accent}
                      fillOpacity={0.18}
                      isAnimationActive={false}
                    />
                    <Line
                      dataKey="lift"
                      stroke={t['chart-line']}
                      strokeWidth={2}
                      dot={{ r: 3 }}
                      isAnimationActive={false}
                      connectNulls
                    />
                  </ComposedChart>
                </ResponsiveContainer>
              )}
            </div>
          </Card>
          <div className="grid gap-5 lg:grid-cols-2">
            <Card title="What it is worth">
              {!r ? (
                <Skeleton className="h-16" />
              ) : r.revenue.incrementalMinor === null ? (
                <p className="text-fg-2">
                  We need more holdout data before putting a number on it.
                </p>
              ) : (
                <p className="text-fg">
                  About{' '}
                  <span className="font-semibold">
                    {money(r.revenue.incrementalMinor, r.revenue.currency, { whole: true })} in
                    extra sales
                  </span>{' '}
                  that would not have happened without us, for{' '}
                  {money(r.revenue.feesBilledMinor, r.revenue.currency, { whole: true })} in fees.
                </p>
              )}
            </Card>
            <Card title="How we measure it">
              <ul className="list-disc space-y-1.5 pl-5 text-fg-2">
                <li>
                  One in ten abandoned carts is picked at random and never contacted: the holdout.
                </li>
                <li>
                  We compare how often each group buys within the 72-hour window. The gap is the
                  lift.
                </li>
                <li>
                  Everyone counts, even shoppers we could not reach (intent-to-treat), so the number
                  is never flattered.
                </li>
                <li>Carts whose 72 hours are not over yet are left out until they are.</li>
              </ul>
            </Card>
          </div>
        </div>
      )}
    </Page>
  );
}

function Arm({ rate, n, conv }: { rate: number | null; n: number; conv: number }) {
  return (
    <>
      <p className="num text-xl font-semibold text-fg">{percent(rate, 1)}</p>
      <p className="mt-1 text-fg-2">
        bought · {count(conv)} of {count(n)} carts
      </p>
    </>
  );
}
