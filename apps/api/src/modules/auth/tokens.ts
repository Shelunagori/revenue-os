import { createHash, createHmac, randomBytes } from 'node:crypto';
import { jwtVerify, SignJWT } from 'jose';
import type { Role } from '@revenue-os/shared';

export const AUDIENCE = 'revenue-os-api';

export interface AccessClaims {
  userId: string;
  tenantId: string | null;
  role: Role;
  /** demo account: destructive actions are blocked */
  isDemo?: boolean;
}

export class TokenService {
  private readonly key: Uint8Array;
  constructor(
    secret: string,
    private readonly issuer: string,
    private readonly ttlSec: number,
  ) {
    this.key = new TextEncoder().encode(secret);
  }

  signAccess(c: AccessClaims): Promise<string> {
    return new SignJWT({ tid: c.tenantId, role: c.role, ...(c.isDemo ? { dm: true } : {}) })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(c.userId)
      .setIssuer(this.issuer)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(`${this.ttlSec}s`)
      .sign(this.key);
  }

  async verifyAccess(token: string): Promise<AccessClaims> {
    const { payload } = await jwtVerify(token, this.key, {
      algorithms: ['HS256'],
      issuer: this.issuer,
      audience: AUDIENCE,
    });
    if (typeof payload.sub !== 'string') throw new Error('missing sub');
    return {
      userId: payload.sub,
      tenantId: typeof payload.tid === 'string' ? payload.tid : null,
      role: payload.role as Role,
      isDemo: payload.dm === true,
    };
  }
}

/** Opaque 256-bit refresh token; only its SHA-256 is stored. */
export function newRefreshToken(): { token: string; hash: Buffer } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashRefreshToken(token) };
}

export const hashRefreshToken = (token: string): Buffer =>
  createHash('sha256').update(token).digest();

/**
 * Child refresh tokens are derived, not random: child = HMAC(secret, parent).
 * This lets a second tab that presents the just-rotated parent inside the grace
 * window receive the SAME child, without ever storing a raw token.
 * Unpredictable without both the server secret and the parent token.
 */
export function deriveChildToken(
  secret: string,
  parentToken: string,
): { token: string; hash: Buffer } {
  const token = createHmac('sha256', `refresh-child-v1:${secret}`)
    .update(parentToken)
    .digest('base64url');
  return { token, hash: hashRefreshToken(token) };
}
