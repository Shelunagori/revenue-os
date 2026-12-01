import fp from 'fastify-plugin';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Role } from '@revenue-os/shared';
import { AppError } from '../lib/errors.js';
import type { AccessClaims, TokenService } from '../modules/auth/tokens.js';

declare module 'fastify' {
  interface FastifyRequest {
    auth: AccessClaims | null;
  }
  interface FastifyInstance {
    authenticate: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requireRole: (...roles: Role[]) => (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    /** Demo accounts are read-mostly: destructive settings are blocked. */
    denyDemo: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

export default fp<{ tokens: TokenService }>(async (app, { tokens }) => {
  app.decorateRequest('auth', null);

  app.decorate('authenticate', async (req: FastifyRequest) => {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw new AppError('UNAUTHORIZED', 'Missing access token');
    try {
      req.auth = await tokens.verifyAccess(header.slice(7));
    } catch {
      throw new AppError('UNAUTHORIZED', 'Invalid or expired access token');
    }
  });

  app.decorate('denyDemo', async (req: FastifyRequest) => {
    if (req.auth?.isDemo) throw new AppError('FORBIDDEN', 'This is disabled in the demo account');
  });

  app.decorate(
    'requireRole',
    (...roles: Role[]) =>
      async (req: FastifyRequest, reply: FastifyReply) => {
        await app.authenticate(req, reply);
        if (!req.auth || !roles.includes(req.auth.role))
          throw new AppError('FORBIDDEN', 'Insufficient role');
      },
  );
});
