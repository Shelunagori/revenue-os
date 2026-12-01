/** Every e2e run starts from the seeded demo state (operator "Reset demo store"). */
export default async function globalSetup() {
  const base = process.env.BASE_URL ?? 'http://localhost:3000';
  const login = await fetch(`${base}/api/v1/auth/demo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ as: 'operator' }),
  });
  if (!login.ok) throw new Error(`demo operator login failed: ${login.status} (is the DB seeded?)`);
  const { accessToken } = (await login.json()) as { accessToken: string };
  const reset = await fetch(`${base}/api/v1/platform/demo/reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ reason: 'e2e run: start from seeded state' }),
  });
  if (!reset.ok) throw new Error(`demo reset failed: ${reset.status}`);
}
