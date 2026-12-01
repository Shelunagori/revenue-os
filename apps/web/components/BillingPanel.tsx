'use client';

import { useCallback, useEffect, useState } from 'react';
import type { CreditsResponse, IncrementalityReport, WalletResponse } from '@revenue-os/shared';
import { api, ApiError } from '../lib/api';

const money = (minor: number | null, currency: string | null) =>
  minor === null || !currency
    ? '—'
    : new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(minor / 100);
const pts = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)} pts`;
const day = (d: Date) => d.toISOString().slice(0, 10);

export function BillingPanel({
  navigate = (url: string) => window.location.assign(url),
}: {
  navigate?: (url: string) => void;
}) {
  const [wallet, setWallet] = useState<WalletResponse | null>(null);
  const [credits, setCredits] = useState<CreditsResponse['credits']>([]);
  const [report, setReport] = useState<IncrementalityReport | null>(null);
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
    setCredits(c.credits);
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
      setMsg(`Added ${money(amountMajor * 100, wallet?.currency ?? 'USD')} (simulated).`);
    } catch (e) {
      setMsg(e instanceof ApiError ? e.message : 'Top-up failed');
    }
  }

  return (
    <section className="mt-10 grid gap-6 lg:grid-cols-3">
      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <h2 className="font-semibold">Wallet</h2>
        <p className="mt-2 text-3xl font-semibold">
          {wallet ? money(wallet.balanceMinor, wallet.currency) : '…'}
        </p>
        {wallet?.paused && (
          <p className="mt-2 rounded bg-amber-50 p-2 text-sm text-amber-800">
            New contacts are paused until you top up.
            {wallet.debtMinor > 0 && (
              <span className="block">
                Debt {money(wallet.debtMinor, wallet.currency)} (fees for journeys contacted
                earlier).
              </span>
            )}
          </p>
        )}
        <div className="mt-4 flex flex-wrap gap-2">
          {[50, 100, 250, 500].map((a) => (
            <button
              key={a}
              onClick={() => topup(a)}
              className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm hover:bg-slate-50"
            >
              ${a}
            </button>
          ))}
        </div>
        <p className="mt-2 text-xs text-slate-500">
          Shopify stores pay on their Shopify bill; others are simulated.
        </p>
        {msg && <p className="mt-2 text-sm">{msg}</p>}
      </div>

      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200 lg:col-span-2">
        <h2 className="font-semibold">Incrementality (last 30 days, holdout-based)</h2>
        {report && (
          <div className="mt-3 grid gap-3 text-sm sm:grid-cols-3">
            <div>
              <p className="text-slate-500">Recovery rate</p>
              <p>
                treated {(100 * (report.treated.rate ?? 0)).toFixed(1)}% (n=
                {report.treated.journeys}) · holdout {(100 * (report.holdout.rate ?? 0)).toFixed(1)}
                % (n=
                {report.holdout.journeys})
              </p>
            </div>
            <div>
              <p className="text-slate-500">Lift</p>
              <p className="text-lg font-semibold">
                {report.lift.absolute === null ? '—' : pts(report.lift.absolute)}
              </p>
              {report.lift.ci95 && (
                <p className="text-slate-500">
                  95% CI {(report.lift.ci95[0] * 100).toFixed(1)} to{' '}
                  {(report.lift.ci95[1] * 100).toFixed(1)} pts
                </p>
              )}
              <p className={report.significant ? 'text-emerald-700' : 'text-slate-500'}>
                {report.insufficientData
                  ? 'not enough data yet'
                  : report.significant
                    ? 'significant'
                    : 'not significant'}
              </p>
            </div>
            <div>
              <p className="text-slate-500">Incremental revenue</p>
              <p className="text-lg font-semibold">
                {money(report.revenue.incrementalMinor, report.revenue.currency)}
              </p>
              <p className="text-slate-500">
                fees billed {money(report.revenue.feesBilledMinor, report.revenue.currency)}
              </p>
            </div>
          </div>
        )}
      </div>

      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200 lg:col-span-3">
        <h2 className="font-semibold">Credited orders</h2>
        <table className="mt-3 w-full text-left text-sm">
          <thead className="text-slate-500">
            <tr>
              <th className="py-1">Order</th>
              <th>Status</th>
              <th>Why</th>
              <th>Order</th>
              <th>Fee</th>
              <th>Refunded fee</th>
              <th>Shopify tag</th>
            </tr>
          </thead>
          <tbody>
            {credits.map((c) => (
              <tr key={c.id} className="border-t border-slate-100">
                <td className="py-1 font-mono">{c.orderExternalId}</td>
                <td>{c.status}</td>
                <td>
                  {c.reasons.map((r) => (
                    <span key={r} className="mr-1 rounded bg-slate-100 px-1.5 py-0.5 text-xs">
                      {r}
                    </span>
                  ))}
                </td>
                <td>{money(c.orderAmountMinor, c.orderCurrency)}</td>
                <td>{money(c.feeMinor, c.feeCurrency)}</td>
                <td>{c.reversedFeeMinor ? money(c.reversedFeeMinor, c.feeCurrency) : '—'}</td>
                <td>{c.taggedOnShopify ? 'revenue-os' : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
