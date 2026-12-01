'use client';

import { useState, type FormEvent } from 'react';
import { api, ApiError } from '../lib/api';
import { money, percent } from '../lib/format';

interface Merchant {
  tenantId: string;
  name: string;
  isDemo: boolean;
  journeys: number;
  contacted: number;
  recovered: number;
  treatedRate: number | null;
  holdoutRate: number | null;
  recoveredRevenueMinor: number;
  feesMinor: number;
  walletMinor: number;
  currency: string;
}
interface MerchantsResponse {
  days: number;
  merchants: Merchant[];
  totals: {
    journeys: number;
    recovered: number;
    recoveredRevenueMinor: number;
    feesMinor: number;
    currency: string;
  };
}
type Detail = Record<string, unknown> & { tenant?: { id: string; name: string } };

/** Operator console: every cross-merchant read states a reason and is audited server-side. */
export function OperatorView() {
  const [reason, setReason] = useState('');
  const [data, setData] = useState<MerchantsResponse | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const q = () => `reason=${encodeURIComponent(reason.trim())}`;

  async function load(e?: FormEvent) {
    e?.preventDefault();
    setMsg(null);
    try {
      setData(await api<MerchantsResponse>(`/platform/merchants?${q()}`));
    } catch (err) {
      setMsg(err instanceof ApiError ? err.message : 'Could not load merchants');
    }
  }

  async function open(m: Merchant) {
    setDetail(await api<Detail>(`/platform/merchants/${m.tenantId}?${q()}`));
  }

  async function reset() {
    setMsg(null);
    try {
      await api('/platform/demo/reset', {
        method: 'POST',
        body: JSON.stringify({ reason: reason.trim() }),
      });
      if (data) await load(); // reload first: load() clears the status line
      setMsg('Demo store reset to its seeded state.');
    } catch (err) {
      setMsg(err instanceof ApiError ? err.message : 'Reset failed');
    }
  }

  const ready = reason.trim().length >= 5;
  return (
    <div>
      <form onSubmit={load} className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col text-sm text-sage">
          Why are you looking? (saved in the audit log)
          <input
            className="field mt-1 w-72 text-base"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="e.g. weekly review"
          />
        </label>
        <button className="btn-primary" disabled={!ready}>
          Show merchants
        </button>
        <button type="button" className="btn-quiet" disabled={!ready} onClick={reset}>
          Reset demo store
        </button>
      </form>
      {msg && (
        <p role="status" className="mt-3 text-sm">
          {msg}
        </p>
      )}

      {data && (
        <>
          <p className="page-title mt-10">Recovered for all merchants, last {data.days} days</p>
          <p className="headline-num mt-1">
            {money(data.totals.recoveredRevenueMinor, data.totals.currency, { whole: true })}
          </p>
          <p className="mt-2 text-sage">
            {data.totals.recovered.toLocaleString('en-US')} orders across {data.merchants.length}{' '}
            stores. Fees earned{' '}
            {money(data.totals.feesMinor, data.totals.currency, { whole: true })}.
          </p>
          <section className="section overflow-x-auto">
            <table className="data-table min-w-[640px]">
              <thead>
                <tr>
                  <th>Store</th>
                  <th>Carts</th>
                  <th>Recovered</th>
                  <th>Bought (contacted / holdout)</th>
                  <th>Fees</th>
                  <th>Wallet</th>
                </tr>
              </thead>
              <tbody>
                {data.merchants.map((m) => (
                  <tr key={m.tenantId}>
                    <td>
                      <button
                        className="text-left font-medium text-pine underline-offset-2 hover:underline"
                        onClick={() => open(m)}
                      >
                        {m.name}
                      </button>
                    </td>
                    <td className="tabular-nums">{m.journeys.toLocaleString('en-US')}</td>
                    <td className="tabular-nums">
                      {money(m.recoveredRevenueMinor, m.currency, { whole: true })}
                    </td>
                    <td className="tabular-nums">
                      {percent(m.treatedRate)} / {percent(m.holdoutRate)}
                    </td>
                    <td className="tabular-nums">
                      {money(m.feesMinor, m.currency, { whole: true })}
                    </td>
                    <td className={`tabular-nums ${m.walletMinor < 2000 ? 'text-alert' : ''}`}>
                      {money(m.walletMinor, m.currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </>
      )}

      {detail?.tenant && (
        <section className="section">
          <h2 className="section-title">{detail.tenant.name}</h2>
          <p className="mt-1 text-sm text-sage">Read-only. No customer details are shown here.</p>
          <dl className="mt-4 grid gap-4 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-sage">Journeys by status</dt>
              <dd className="mt-1">
                {Object.entries((detail.journeysByStatus as Record<string, number>) ?? {}).map(
                  ([k, v]) => (
                    <span key={k} className="pill mr-1">
                      {k.replace('_', ' ')} {v}
                    </span>
                  ),
                )}
              </dd>
            </div>
            <div>
              <dt className="text-sage">Calls</dt>
              <dd className="mt-1">
                {Object.entries((detail.callsByOutcome as Record<string, number>) ?? {}).map(
                  ([k, v]) => (
                    <span key={k} className="pill mr-1">
                      {k.replace(/_/g, ' ')} {v}
                    </span>
                  ),
                )}
              </dd>
            </div>
          </dl>
        </section>
      )}
    </div>
  );
}
