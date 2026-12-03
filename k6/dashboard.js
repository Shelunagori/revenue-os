// Read mix of a merchant dashboard (demo merchant on the seeded DB).
import http from 'k6/http';
import { check } from 'k6';
import { API } from './lib.js';

export const options = {
  vus: Number(__ENV.VUS || 30),
  duration: __ENV.DURATION || '60s',
  thresholds: { http_req_duration: ['p(95)<400'], http_req_failed: ['rate<0.01'] },
};

export function setup() {
  const r = http.post(`${API}/api/v1/auth/demo`, JSON.stringify({ as: 'merchant' }), {
    headers: { 'content-type': 'application/json' },
  });
  return { token: r.json('accessToken') };
}

const PATHS = [
  '/overview',
  '/journeys?limit=25', // list page sizes are 10, 25 or 50
  '/billing/wallet',
  '/billing/credits',
  '/calls',
  '/human-queue',
];
export default function (data) {
  const path = PATHS[Math.floor(Math.random() * PATHS.length)];
  const r = http.get(`${API}/api/v1${path}`, {
    headers: { authorization: `Bearer ${data.token}` },
    tags: { name: path.split('?')[0] },
  });
  check(r, { 200: (x) => x.status === 200 });
}
