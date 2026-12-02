'use client';

import { useCallback, useEffect, useState } from 'react';
import type { CreditsResponse, IncrementalityReport, WalletResponse } from '@revenue-os/shared';
import { api, ApiError } from '../lib/api';
import { money, percent } from '../lib/format';
import { Chip, type Tone } from './ui';

const day = (d: Date) => d.toISOString().slice(0, 10);
const REASON: Record<string, string> = {
  link_click: 'Clicked link',
  discount_code: 'Used code',
  answered_call: 'Answered call',
};
const STATUS: Record<string, [string, Tone]> = {
  credited: ['Ours', 'green'],
  not_credited: ['Not ours', 'grey'],
  pending: ['Checking', 'amber'],
};
const PAGE = 15;

/** Billing: one headline (wallet), the honest lift, then recent orders in plain words. */
export function BillingPanel({
  navigate = (url: string) => window.location.assign(url),
}: {
  navigate?: (url: string) => void;
}) {
  const [wallet, setWallet] = useState<WalletResponse | null>(null);
  const [credits, setCredits] = useState<CreditsResponse['credits']>([]);
  const [report, setReport] = useState<IncrementalityReport | null>(null);
  const [all, setAll] = useState(false);
  const [showNotOurs, setShowNotOurs] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    const to = new Date();
    const from = new Date(to.getTime() - 30 * 86_400_000);
    const [w, c, r] = await Promise.all([
      api<WalletResponse>('/billing/wallet'),
      api<CreditsResponse>('/billing/credits'),
      api<IncrementalityReport>(`/reports/incrementality?from=${day(from)}&to=${day(to)}`),
    ]);
    setWallet(w);
    setCredits(c.credits ?? []);
    setReport(r);
  }, []);
  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  async function topup(amountMajor: number) {
    setMsg(null);
    try {
      const r = await api<{ status: string; confirmationUrl?: string }>('/billing/topups', {
        method: 'POST',
        body: JSON.stringify({ amountMajor }),
      });
      if (r.confirmationUrl) return navigate(r.confirmationUrl); // approve on the Shopify bill
      await load();
      setMsg(`Added ${money(amountMajor * 100, wallet?.currency ?? 'USD', { whole: true })}.`);
    } catch (e) {
      setMsg(e instanceof ApiError ? e.message : 'Top-up failed');
    }
  }

  // "Not ours" orders are hidden by default: they cost nothing and crowd the list.
  const visible = showNotOurs ? credits : credits.filter((c) => c.status !== 'not_credited');
  const hidden = credits.length - visible.length;
  const shown = all ? visible : visible.slice(0, PAGE);
  const lift = report?.lift;
  return (
    <div>
      <p className="page-title">Wallet balance</p>
      <p className="headline-num mt-1">
        {wallet ? money(wallet.balanceMinor, wallet.currency) : '…'}
      </p>
      {wallet?.paused ? (
        <p className="mt-3 max-w-prose rounded-lg bg-amber-soft p-3 text-sm text-amber-ink">
          New contacts are paused until you top up.
          {wallet.debtMinor > 0 && (
            <>
              {' '}
              Debt {money(wallet.debtMinor, wallet.currency)} (fees for shoppers contacted earlier).
            </>
          )}
        </p>
      ) : (
        <p className="mt-2 text-sage">
          We take our share of each recovered order from this balance.
        </p>
      )}
      <div className="mt-5 flex flex-wrap items-center gap-2">
        <span className="mr-1 text-sm text-sage">Add funds</span>
        {[50, 100, 250, 500].map((a) => (
          <button key={a} onClick={() => topup(a)} className="btn-quiet">
            ${a}
          </button>
        ))}
      </div>
      <p className="mt-2 text-sm text-sage">
        Shopify stores pay on their Shopify bill. Other stores use a simulated top-up in this demo.
      </p>
      {msg && <p className="mt-2 text-sm">{msg}</p>}

      {report && (
        <section className="card mt-10">
          <h2 className="section-title">Is it working?</h2>
          {report.insufficientData || lift?.absolute === null || lift?.absolute === undefined ? (
            <p className="mt-3 max-w-prose text-sage">
              Not enough holdout data yet in the last 30 days. Check back in a few weeks.
            </p>
          ) : (
            <div className="mt-3 max-w-prose space-y-2">
              <p>
                In the last 30 days, shoppers we contacted bought{' '}
                {Math.round(Math.abs(lift.absolute) * 100)} points{' '}
                {lift.absolute >= 0 ? 'more' : 'less'} often than the ones we left alone (
                {percent(report.treated.rate)} vs {percent(report.holdout.rate)}).
              </p>
              {lift.ci95 && (
                <p className="text-sm text-sage">
                  95% confidence: between {Math.round(lift.ci95[0] * 100)} and{' '}
                  {Math.round(lift.ci95[1] * 100)} points.{' '}
                  {report.significant ? 'A real effect, not chance.' : 'Could still be chance.'}
                </p>
              )}
              <p>
                That is about{' '}
                <span className="font-semibold">
                  {money(report.revenue.incrementalMinor, report.revenue.currency, { whole: true })}{' '}
                  in extra sales
                </span>
                , for{' '}
                {money(report.revenue.feesBilledMinor, report.revenue.currency, { whole: true })} in
                fees.
              </p>
            </div>
          )}
        </section>
      )}

      <section className="card mt-6">
        <h2 className="section-title">Recent orders</h2>
        <p className="mt-1 text-sm text-sage">
          Ours means the shopper clicked our link, used our code or took our call, then bought
          within 72 hours.
        </p>
        <label className="mt-3 inline-flex items-center gap-2 text-sm text-sage">
          <input
            type="checkbox"
            checked={showNotOurs}
            onChange={(e) => setShowNotOurs(e.target.checked)}
            className="h-4 w-4 accent-[var(--color-moss)]"
          />
          Show orders that were not ours{hidden > 0 && !showNotOurs ? ` (${hidden} hidden)` : ''}
        </label>
        <div className="mt-4 overflow-x-auto">
          <table className="data-table min-w-[560px]">
            <thead>
              <tr>
                <th>Order</th>
                <th>Order total</th>
                <th>Why</th>
                <th>Our fee</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((c) => (
                <tr key={c.id}>
                  <td>
                    <span className="font-medium">{c.orderExternalId}</span>
                    <span className="ml-2">
                      <Chip tone={STATUS[c.status]?.[1] ?? 'grey'}>
                        {STATUS[c.status]?.[0] ?? c.status}
                      </Chip>
                    </span>
                  </td>
                  <td className="tabular-nums">{money(c.orderAmountMinor, c.orderCurrency)}</td>
                  <td className="text-sage">
                    {c.reasons.map((r) => REASON[r] ?? r).join(', ') || '—'}
                  </td>
                  <td className="tabular-nums">
                    {money(c.feeMinor, c.feeCurrency)}
                    {c.reversedFeeMinor > 0 && (
                      <span className="ml-2 text-sm text-sage">
                        {money(c.reversedFeeMinor, c.feeCurrency)} refunded
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {visible.length > PAGE && (
          <button className="btn-quiet mt-4" onClick={() => setAll(!all)}>
            {all ? 'Show fewer' : `Show all ${visible.length}`}
          </button>
        )}
      </section>
    </div>
  );
}
