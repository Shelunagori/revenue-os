// FREE TIER, NOT REPRESENTATIVE: a light smoke run against the deployed demo
// (Render free sleeps and is CPU-throttled; Neon free autosuspends).
import http from 'k6/http';
import { check, sleep } from 'k6';

const API = __ENV.API_URL;
export const options = { vus: 3, duration: '30s', thresholds: { http_req_failed: ['rate<0.05'] } };
export function setup() {
  http.get(`${API}/health`, { timeout: '90s' }); // wake it up first
  const r = http.post(`${API}/api/v1/auth/demo`, JSON.stringify({ as: 'merchant' }), {
    headers: { 'content-type': 'application/json' },
  });
  return { token: r.json('accessToken') };
}
export default function (data) {
  check(http.get(`${API}/health`), { health: (r) => r.status === 200 });
  check(
    http.get(`${API}/api/v1/overview`, { headers: { authorization: `Bearer ${data.token}` } }),
    { overview: (r) => r.status === 200 },
  );
  sleep(1);
}
