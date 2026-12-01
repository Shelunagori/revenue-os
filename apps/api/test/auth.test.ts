import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { SignJWT } from 'jose';
import {
  cookieFrom,
  JWT_SECRET,
  makeApp,
  ownerClient,
  rawSetCookie,
  register,
  resetDb,
} from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => {
  app = await makeApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(resetDb);

const refresh = (cookie: string | undefined) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/auth/refresh',
    cookies: cookie ? { rt: cookie } : {},
  });
const me = (token: string) =>
  app.inject({
    method: 'GET',
    url: '/api/v1/auth/me',
    headers: { authorization: `Bearer ${token}` },
  });

async function ownerQuery(q: string) {
  const c = ownerClient();
  await c.connect();
  const r = await c.query(q);
  await c.end();
  return r;
}
const ageUsedTokens = (sec: number) =>
  ownerQuery(
    `UPDATE refresh_tokens SET used_at = now() - interval '${sec} seconds' WHERE used_at IS NOT NULL`,
  );
const resetUsedAt = () =>
  ownerQuery(`UPDATE refresh_tokens SET used_at = now() WHERE used_at IS NOT NULL`);
const countTokens = async () =>
  Number((await ownerQuery('SELECT count(*) FROM refresh_tokens')).rows[0].count);

async function auditActions(): Promise<string[]> {
  const c = ownerClient();
  await c.connect();
  const r = await c.query('SELECT action FROM audit_log ORDER BY id');
  await c.end();
  return r.rows.map((x) => x.action);
}

describe('POST /auth/register', () => {
  it('creates tenant + owner, returns access token and sets refresh cookie', async () => {
    const { res, body, cookie } = await register(app);
    expect(res.statusCode).toBe(201);
    expect(body.accessToken).toEqual(expect.any(String));
    expect(body.user).toMatchObject({ email: 'owner@acme.test', role: 'owner' });
    expect(body.user.tenantId).toEqual(expect.any(String));
    expect(cookie).toBeTruthy();
  });

  it('sets refresh cookie with httpOnly, Secure, SameSite=Strict, scoped path', async () => {
    const { res } = await register(app);
    const set = rawSetCookie(res);
    expect(set).toMatch(/HttpOnly/i);
    expect(set).toMatch(/Secure/i);
    expect(set).toMatch(/SameSite=Strict/i);
    expect(set).toMatch(/Path=\/api\/v1\/auth/);
  });

  it('stores the password as argon2id, never plaintext', async () => {
    await register(app);
    const c = ownerClient();
    await c.connect();
    const r = await c.query('SELECT password_hash FROM users');
    await c.end();
    expect(r.rows[0].password_hash).toMatch(/^\$argon2id\$/);
  });

  it('rejects a duplicate email with 409', async () => {
    await register(app);
    const { res } = await register(app, 'OWNER@acme.test', 'Other');
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('CONFLICT');
  });

  it('rejects invalid payload with 400 and a uniform error shape', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { tenantName: 'x', email: 'bad', password: 'short' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({
      code: 'VALIDATION_ERROR',
      requestId: expect.any(String),
    });
  });

  it('cannot self-assign a role (strict schema)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        tenantName: 'Evil',
        email: 'e@e.test',
        password: 'correct-horse-9',
        role: 'platform_admin',
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it('writes an audit row', async () => {
    await register(app);
    expect(await auditActions()).toContain('auth.register');
  });
});

describe('POST /auth/login', () => {
  it('logs in with correct credentials', async () => {
    await register(app);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'Owner@Acme.test', password: 'correct-horse-9' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().accessToken).toEqual(expect.any(String));
    expect(cookieFrom(res)).toBeTruthy();
  });

  it('returns the same 401 for wrong password and unknown email (no enumeration)', async () => {
    await register(app);
    const wrong = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'owner@acme.test', password: 'nope-nope-nope' },
    });
    const unknown = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'ghost@acme.test', password: 'nope-nope-nope' },
    });
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json().error.message).toBe(unknown.json().error.message);
  });

  it('audits successful and failed logins', async () => {
    await register(app);
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'owner@acme.test', password: 'correct-horse-9' },
    });
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'owner@acme.test', password: 'wrong-wrong-1' },
    });
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'ghost@acme.test', password: 'wrong-wrong-1' },
    });
    const actions = await auditActions();
    expect(actions).toContain('auth.login');
    expect(actions.filter((a) => a === 'auth.login_failed')).toHaveLength(2);
  });
});

describe('GET /auth/me', () => {
  it('returns user and tenant for a valid token', async () => {
    const { body } = await register(app);
    const res = await me(body.accessToken);
    expect(res.statusCode).toBe(200);
    expect(res.json().user.email).toBe('owner@acme.test');
    expect(res.json().tenant.name).toBe('Acme Store');
  });

  it('rejects missing token', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/auth/me' });
    expect(res.statusCode).toBe(401);
  });

  it('rejects a tampered token', async () => {
    const { body } = await register(app);
    const parts = body.accessToken.split('.');
    const tampered = `${parts[0]}.${parts[1]}x.${parts[2]}`;
    expect((await me(tampered)).statusCode).toBe(401);
  });

  it('rejects a token signed with another secret', async () => {
    const forged = await new SignJWT({ tid: null, role: 'platform_admin' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('00000000-0000-0000-0000-000000000000')
      .setIssuer('revenue-os')
      .setAudience('revenue-os-api')
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode('another-secret-another-secret-12345'));
    expect((await me(forged)).statusCode).toBe(401);
  });

  it('rejects an expired token', async () => {
    const { body } = await register(app);
    const expired = await new SignJWT({ tid: body.user.tenantId, role: 'owner' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(body.user.id)
      .setIssuer('revenue-os')
      .setAudience('revenue-os-api')
      .setIssuedAt(Math.floor(Date.now() / 1000) - 3600)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(new TextEncoder().encode(JWT_SECRET));
    expect((await me(expired)).statusCode).toBe(401);
  });

  it('rejects alg=none tokens', async () => {
    const { body } = await register(app);
    const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const none = `${enc({ alg: 'none', typ: 'JWT' })}.${enc({ sub: body.user.id, role: 'owner', iss: 'revenue-os', aud: 'revenue-os-api', exp: 9999999999 })}.`;
    expect((await me(none)).statusCode).toBe(401);
  });
});

describe('POST /auth/refresh', () => {
  it('rotates: returns a new access token and a new refresh cookie', async () => {
    const { cookie } = await register(app);
    const res = await refresh(cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json().accessToken).toEqual(expect.any(String));
    const next = cookieFrom(res);
    expect(next).toBeTruthy();
    expect(next).not.toBe(cookie);
  });

  it('new access token from refresh works on /me', async () => {
    const { cookie } = await register(app);
    const res = await refresh(cookie);
    expect((await me(res.json().accessToken)).statusCode).toBe(200);
  });

  it('rejects a missing cookie', async () => {
    expect((await refresh(undefined)).statusCode).toBe(401);
  });

  it('rejects an unknown token', async () => {
    expect((await refresh('definitely-not-a-real-token')).statusCode).toBe(401);
  });

  it('REUSE ATTACK: replaying a rotated token after the grace window revokes the whole family', async () => {
    const { cookie: stolen } = await register(app);
    const r1 = await refresh(stolen);
    const legit = cookieFrom(r1);
    expect(r1.statusCode).toBe(200);
    await ageUsedTokens(11);
    // Attacker replays the old (already used) token after the grace window.
    const replay = await refresh(stolen);
    expect(replay.statusCode).toBe(401);
    // The legit client's newest token is now dead too.
    expect((await refresh(legit)).statusCode).toBe(401);
    expect(await auditActions()).toContain('auth.refresh_reuse_detected');
  });

  it('GRACE: two tabs refreshing with the same token within 10s both get the SAME child', async () => {
    const { cookie } = await register(app);
    const tab1 = await refresh(cookie);
    const tab2 = await refresh(cookie);
    expect(tab1.statusCode).toBe(200);
    expect(tab2.statusCode).toBe(200);
    expect(cookieFrom(tab2)).toBe(cookieFrom(tab1));
    expect((await me(tab2.json().accessToken)).statusCode).toBe(200);
    expect((await refresh(cookieFrom(tab1))).statusCode).toBe(200);
    expect(await auditActions()).not.toContain('auth.refresh_reuse_detected');
    expect(await countTokens()).toBe(3); // root, child, grandchild: no extra siblings
  });

  it('GRACE: concurrent refreshes with the same token all resolve to one child', async () => {
    const { cookie } = await register(app);
    const results = await Promise.all([refresh(cookie), refresh(cookie), refresh(cookie)]);
    const ok = results.filter((r) => r.statusCode === 200);
    expect(ok.length).toBe(3);
    expect(new Set(ok.map((r) => cookieFrom(r))).size).toBe(1);
    expect(await countTokens()).toBe(2);
  });

  it('GRACE does not apply after logout (family revoked)', async () => {
    const { cookie } = await register(app);
    const r1 = await refresh(cookie);
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      cookies: { rt: cookieFrom(r1)! },
    });
    expect((await refresh(cookie)).statusCode).toBe(401);
  });

  it('GRACE does not resurrect a family revoked by reuse detection', async () => {
    const { cookie } = await register(app);
    await refresh(cookie);
    await ageUsedTokens(11);
    expect((await refresh(cookie)).statusCode).toBe(401);
    await resetUsedAt();
    expect((await refresh(cookie)).statusCode).toBe(401);
  });

  it('GRACE window boundary: 9s ago is accepted, 11s ago is reuse', async () => {
    const { cookie } = await register(app);
    await refresh(cookie);
    await ageUsedTokens(9);
    expect((await refresh(cookie)).statusCode).toBe(200);
    await ageUsedTokens(11);
    expect((await refresh(cookie)).statusCode).toBe(401);
  });

  it('rejects an expired refresh token', async () => {
    const { cookie } = await register(app);
    const c = ownerClient();
    await c.connect();
    await c.query(`UPDATE refresh_tokens SET expires_at = now() - interval '1 minute'`);
    await c.end();
    expect((await refresh(cookie)).statusCode).toBe(401);
  });
});

describe('POST /auth/logout', () => {
  it('revokes the family and clears the cookie', async () => {
    const { cookie } = await register(app);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      cookies: { rt: cookie! },
    });
    expect(res.statusCode).toBe(204);
    expect(rawSetCookie(res)).toMatch(/rt=;/);
    expect((await refresh(cookie)).statusCode).toBe(401);
    expect(await auditActions()).toContain('auth.logout');
  });

  it('is idempotent without a cookie', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/logout' });
    expect(res.statusCode).toBe(204);
  });
});

describe('rate limiting', () => {
  it('refresh has its own, higher budget than login (a dashboard refreshes often)', async () => {
    const limited = await makeApp({ RATE_LIMIT_AUTH_PER_MIN: '2' });
    const codes: number[] = [];
    for (let i = 0; i < 5; i++)
      codes.push(
        (await limited.inject({ method: 'POST', url: '/api/v1/auth/refresh' })).statusCode,
      );
    await limited.close();
    expect(codes).toEqual([401, 401, 401, 401, 401]); // 5 > 2 login budget, still not 429
  });

  it('returns 429 after the auth limit is exceeded', async () => {
    const limited = await makeApp({ RATE_LIMIT_AUTH_PER_MIN: '3' });
    const hit = () =>
      limited.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'x@y.test', password: 'whatever-1' },
      });
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await hit()).statusCode);
    await limited.close();
    expect(codes.slice(0, 3)).toEqual([401, 401, 401]);
    expect(codes[3]).toBe(429);
  });
});
