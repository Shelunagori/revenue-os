import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { DemoLoginBody, LoginBody, RegisterBody } from '@revenue-os/shared';
import { AppError, parse } from '../../lib/errors.js';
import type { AuthService, ClientMeta } from './service.js';

export const REFRESH_COOKIE = 'rt';
const COOKIE_PATH = '/api/v1/auth';

export interface AuthRouteOptions {
  service: AuthService;
  refreshTtlDays: number;
  authRateLimit: number;
  demoEnabled: boolean;
}

export async function authRoutes(app: FastifyInstance, opts: AuthRouteOptions): Promise<void> {
  const { service } = opts;
  const meta = (req: FastifyRequest): ClientMeta => ({
    ip: req.ip ?? null,
    userAgent: req.headers['user-agent'] ?? null,
  });
  const setRefresh = (reply: FastifyReply, token: string) =>
    reply.setCookie(REFRESH_COOKIE, token, {
      httpOnly: true,
      secure: true,
      sameSite: 'strict',
      path: COOKIE_PATH,
      maxAge: opts.refreshTtlDays * 86_400,
    });
  const limited = { rateLimit: { max: opts.authRateLimit, timeWindow: '1 minute' } };
  // Refresh is guarded by a 256-bit single-use token (not guessable), and dashboards
  // refresh on every load/tab: a separate, higher budget than password login.
  const refreshLimited = { rateLimit: { max: opts.authRateLimit * 6, timeWindow: '1 minute' } };

  app.post('/register', { config: limited }, async (req, reply) => {
    const body = parse(RegisterBody, req.body);
    const s = await service.register(body, meta(req));
    setRefresh(reply, s.refreshToken);
    return reply.code(201).send({ accessToken: s.accessToken, user: s.user });
  });

  app.post('/login', { config: limited }, async (req, reply) => {
    const body = parse(LoginBody, req.body);
    const s = await service.login(body.email, body.password, meta(req));
    setRefresh(reply, s.refreshToken);
    return { accessToken: s.accessToken, user: s.user };
  });

  // One-click demo ("Try as Merchant" / "Try as Operator"). Off with DEMO_LOGIN_ENABLED=false.
  app.post('/demo', { config: limited }, async (req, reply) => {
    if (!opts.demoEnabled) throw new AppError('NOT_FOUND', 'Route not found');
    const { as } = parse(DemoLoginBody, req.body);
    const s = await service.demoLogin(as, meta(req));
    setRefresh(reply, s.refreshToken);
    return { accessToken: s.accessToken, user: s.user };
  });

  app.post('/refresh', { config: refreshLimited }, async (req, reply) => {
    const token = req.cookies[REFRESH_COOKIE];
    if (!token) {
      throw new AppError('UNAUTHORIZED', 'Missing refresh token');
    }
    try {
      const r = await service.refresh(token, meta(req));
      setRefresh(reply, r.refreshToken);
      return { accessToken: r.accessToken };
    } catch (e) {
      reply.clearCookie(REFRESH_COOKIE, { path: COOKIE_PATH });
      throw e;
    }
  });

  app.post('/logout', async (req, reply) => {
    await service.logout(req.cookies[REFRESH_COOKIE], meta(req));
    reply.clearCookie(REFRESH_COOKIE, {
      path: COOKIE_PATH,
      httpOnly: true,
      secure: true,
      sameSite: 'strict',
    });
    return reply.code(204).send();
  });

  app.get('/me', { preHandler: app.authenticate }, async (req) => {
    return service.me(req.auth!.userId, req.auth!.tenantId);
  });
}
