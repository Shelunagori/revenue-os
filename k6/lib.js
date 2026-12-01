import crypto from 'k6/crypto';
import http from 'k6/http';

export const API = __ENV.API_URL || 'http://localhost:4000';

export function signedGeneric(fx, event) {
  const body = JSON.stringify(event);
  const ts = Math.floor(Date.now() / 1000);
  const sig = 'v1=' + crypto.hmac('sha256', fx.secret, `${ts}.${body}`, 'hex');
  return http.post(`${API}/webhooks/generic`, body, {
    headers: {
      'content-type': 'application/json',
      'x-revos-key-id': fx.keyId,
      'x-revos-timestamp': String(ts),
      'x-revos-signature': sig,
    },
    tags: { name: 'webhook' },
  });
}

export function login(email, password) {
  const r = http.post(`${API}/api/v1/auth/login`, JSON.stringify({ email, password }), {
    headers: { 'content-type': 'application/json' },
  });
  return r.json('accessToken');
}
