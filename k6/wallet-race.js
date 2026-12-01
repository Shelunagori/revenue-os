// Concurrent wallet race: top-ups + (duplicated, overlapping) partial refunds on ONE
// wallet at the same time. Afterwards k6-verify checks the ledger invariants.
import http from 'k6/http';
import { check } from 'k6';
import { API, login, signedGeneric } from './lib.js';

const fx = JSON.parse(open(__ENV.FIXTURE || './fixture.json'));
export const options = {
  scenarios: {
    topups: { executor: 'shared-iterations', vus: 20, iterations: 200, exec: 'topup' },
    refunds: { executor: 'shared-iterations', vus: 50, iterations: fx.orders * 3, exec: 'refund' },
  },
  thresholds: { checks: ['rate>0.99'], http_req_failed: ['rate<0.01'] },
};

export function setup() {
  return { token: login(fx.email, fx.password) };
}

export function topup(data) {
  const r = http.post(`${API}/api/v1/billing/topups`, JSON.stringify({ amountMajor: 50 }), {
    headers: { 'content-type': 'application/json', authorization: `Bearer ${data.token}` },
    tags: { name: 'topup' },
  });
  check(r, { 'top-up 201': (x) => x.status === 201 });
}

// Each order gets two partial refunds (r0, r1), each delivered ~1.5 times on average
// (duplicates race each other), in random order.
export function refund() {
  const it = Math.floor(Math.random() * fx.orders);
  const which = Math.random() < 0.5 ? 0 : 1;
  const r = signedGeneric(fx, {
    id: `evt_k6_${it}_${which}`,
    type: 'refund',
    occurred_at: new Date().toISOString(),
    data: {
      order_id: `k6o${it}`,
      refund_id: `re_${it}_${which}`,
      currency: 'USD',
      amount_minor: 3000 + which * 1000,
    },
  });
  check(r, {
    'refund accepted (202) or duplicate (200)': (x) => x.status === 202 || x.status === 200,
  });
}
