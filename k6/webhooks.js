// Ingestion burst: signed generic webhooks with ~20% duplicate deliveries and
// out-of-order updates. Measures accept latency; processing happens async.
import { check } from 'k6';
import { signedGeneric } from './lib.js';

const fx = JSON.parse(open(__ENV.FIXTURE || './fixture.json'));
export const options = {
  scenarios: {
    burst: {
      executor: 'constant-arrival-rate',
      rate: Number(__ENV.RATE || 200),
      timeUnit: '1s',
      duration: __ENV.DURATION || '60s',
      preAllocatedVUs: 100,
      maxVUs: 400,
    },
  },
  thresholds: {
    http_req_duration: ['p(95)<250'],
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
  },
};

export default function () {
  const n = Math.floor(Math.random() * 1e9);
  const dup = Math.random() < 0.2;
  const id = dup ? `evt_dup_${n % 500}` : `evt_${__VU}_${__ITER}_${n}`;
  const minutesAgo = Math.floor(Math.random() * 30);
  const r = signedGeneric(fx, {
    id,
    type: 'abandoned_checkout',
    occurred_at: new Date(Date.now() - minutesAgo * 60000).toISOString(),
    data: {
      checkout_id: `chk_${n % 5000}`,
      customer: { id: `cus_${n % 3000}`, email: `shopper${n % 3000}@example.com` },
      currency: 'USD',
      amount_minor: 1000 + (n % 20000),
    },
  });
  check(r, { 'accepted or duplicate': (x) => x.status === 202 || x.status === 200 });
}
