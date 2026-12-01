import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { MeResponse, PublicUser, RegisterBody, Role } from '@revenue-os/shared';
import { withContext, type Db, type Tx } from '../../db/client.js';
import { audit } from '../../lib/audit.js';
import { AppError } from '../../lib/errors.js';
import { burnPasswordCheck, hashPassword, verifyPassword } from './passwords.js';
import {
  deriveChildToken,
  hashRefreshToken,
  newRefreshToken,
  type TokenService,
} from './tokens.js';

export interface ClientMeta {
  ip: string | null;
  userAgent: string | null;
}

export interface Session {
  accessToken: string;
  refreshToken: string;
  user: PublicUser;
}

const INVALID_CREDENTIALS = 'Invalid email or password';
const INVALID_SESSION = 'Session expired, please log in again';

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return `${base || 'store'}-${randomBytes(3).toString('hex')}`;
}

function isUniqueViolation(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505';
}

export class AuthService {
  constructor(
    private readonly db: Db,
    private readonly tokens: TokenService,
    private readonly refreshTtlDays: number,
    private readonly refreshSecret: string,
    private readonly graceSec: number = 10,
  ) {}

  private async issueRefresh(
    tx: Tx,
    user: { id: string; tenantId: string | null },
    familyId: string,
    parentId: string | null,
    meta: ClientMeta,
    parentToken?: string,
  ): Promise<string> {
    const { token, hash } = parentToken
      ? deriveChildToken(this.refreshSecret, parentToken)
      : newRefreshToken();
    await tx
      .insertInto('refresh_tokens')
      .values({
        id: randomUUID(),
        user_id: user.id,
        tenant_id: user.tenantId,
        family_id: familyId,
        parent_id: parentId,
        token_hash: hash,
        expires_at: new Date(Date.now() + this.refreshTtlDays * 86_400_000),
        ip: meta.ip,
        user_agent: meta.userAgent?.slice(0, 512) ?? null,
      })
      .execute();
    return token;
  }

  private async session(tx: Tx, user: PublicUser, meta: ClientMeta): Promise<Session> {
    const refreshToken = await this.issueRefresh(tx, user, randomUUID(), null, meta);
    const accessToken = await this.tokens.signAccess({
      userId: user.id,
      tenantId: user.tenantId,
      role: user.role,
      isDemo: user.isDemo,
    });
    return { accessToken, refreshToken, user };
  }

  /** One-click demo login (no password). Only users flagged is_demo can be reached. */
  async demoLogin(kind: 'merchant' | 'operator', meta: ClientMeta): Promise<Session> {
    const { rows } = await sql<{ id: string; tenant_id: string | null; email: string; role: Role }>`
      SELECT * FROM auth_demo_user(${kind})`.execute(this.db);
    const row = rows[0];
    if (!row) throw new AppError('NOT_FOUND', 'Demo data is not seeded');
    const user: PublicUser = {
      id: row.id,
      email: row.email,
      role: row.role,
      tenantId: row.tenant_id,
      isDemo: true,
    };
    return withContext(this.db, { tenantId: row.tenant_id, userId: row.id }, async (tx) => {
      await audit(tx, {
        tenantId: row.tenant_id,
        actorUserId: row.id,
        action: 'auth.demo_login',
        meta: { as: kind },
        ...meta,
      });
      return this.session(tx, user, meta);
    });
  }

  async register(body: RegisterBody, meta: ClientMeta): Promise<Session> {
    const tenantId = randomUUID();
    const userId = randomUUID();
    const passwordHash = await hashPassword(body.password);
    try {
      return await withContext(this.db, { tenantId, userId }, async (tx) => {
        await tx
          .insertInto('tenants')
          .values({ id: tenantId, name: body.tenantName, slug: slugify(body.tenantName) })
          .execute();
        await tx
          .insertInto('users')
          .values({
            id: userId,
            tenant_id: tenantId,
            email: body.email,
            password_hash: passwordHash,
            role: 'owner',
          })
          .execute();
        const user: PublicUser = { id: userId, email: body.email, role: 'owner', tenantId };
        await audit(tx, {
          tenantId,
          actorUserId: userId,
          action: 'auth.register',
          target: `tenant:${tenantId}`,
          ...meta,
        });
        return this.session(tx, user, meta);
      });
    } catch (e) {
      if (isUniqueViolation(e))
        throw new AppError('CONFLICT', 'An account with this email already exists');
      throw e;
    }
  }

  async login(email: string, password: string, meta: ClientMeta): Promise<Session> {
    const { rows } = await sql<{
      id: string;
      tenant_id: string | null;
      email: string;
      password_hash: string;
      role: Role;
    }>`SELECT * FROM auth_user_by_email(${email})`.execute(this.db);
    const row = rows[0];

    if (!row) {
      await burnPasswordCheck(password);
      await withContext(this.db, { tenantId: null, userId: null }, (tx) =>
        audit(tx, {
          tenantId: null,
          actorUserId: null,
          action: 'auth.login_failed',
          meta: { reason: 'unknown_email' },
          ...meta,
        }),
      );
      throw new AppError('UNAUTHORIZED', INVALID_CREDENTIALS);
    }

    const ctx = { tenantId: row.tenant_id, userId: row.id };
    if (!(await verifyPassword(row.password_hash, password))) {
      await withContext(this.db, ctx, (tx) =>
        audit(tx, {
          tenantId: row.tenant_id,
          actorUserId: row.id,
          action: 'auth.login_failed',
          meta: { reason: 'bad_password' },
          ...meta,
        }),
      );
      throw new AppError('UNAUTHORIZED', INVALID_CREDENTIALS);
    }

    const user: PublicUser = {
      id: row.id,
      email: row.email,
      role: row.role,
      tenantId: row.tenant_id,
    };
    return withContext(this.db, ctx, async (tx) => {
      await audit(tx, {
        tenantId: row.tenant_id,
        actorUserId: row.id,
        action: 'auth.login',
        ...meta,
      });
      return this.session(tx, user, meta);
    });
  }

  /**
   * Rotates a refresh token. Reusing an already-rotated token within the grace
   * window returns the same child (multi-tab). Reuse after the window is treated
   * as theft: the whole family is revoked and audited.
   */
  async refresh(
    token: string,
    meta: ClientMeta,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const { rows } = await sql<{
      id: string;
      user_id: string;
      tenant_id: string | null;
      family_id: string;
      expires_at: Date;
      used_at: Date | null;
      revoked_at: Date | null;
    }>`SELECT * FROM auth_refresh_by_hash(${hashRefreshToken(token)})`.execute(this.db);
    const row = rows[0];
    if (!row || row.revoked_at || row.expires_at.getTime() <= Date.now()) {
      throw new AppError('UNAUTHORIZED', INVALID_SESSION);
    }

    const ctx = { tenantId: row.tenant_id, userId: row.user_id };
    const result = await withContext(this.db, ctx, async (tx) => {
      const claimed = await tx
        .updateTable('refresh_tokens')
        .set({ used_at: new Date() })
        .where('id', '=', row.id)
        .where('used_at', 'is', null)
        .where('revoked_at', 'is', null)
        .returning('id')
        .executeTakeFirst();

      if (claimed) {
        return this.rotate(tx, row.user_id, row.family_id, row.id, token, meta);
      }

      // Already used. Within the grace window (two tabs / concurrent requests),
      // hand back the same derived child. Time is compared in the DB clock.
      const current = await tx
        .selectFrom('refresh_tokens')
        .select(['revoked_at'])
        .select(
          sql<boolean>`used_at > now() - make_interval(secs => ${this.graceSec})`.as('in_grace'),
        )
        .where('id', '=', row.id)
        .executeTakeFirst();
      if (!current || current.revoked_at) return null; // logged out / already revoked

      if (current.in_grace) {
        const child = await tx
          .selectFrom('refresh_tokens')
          .select(['token_hash'])
          .where('parent_id', '=', row.id)
          .where('revoked_at', 'is', null)
          .executeTakeFirst();
        const derived = deriveChildToken(this.refreshSecret, token);
        if (child && child.token_hash.equals(derived.hash)) {
          const accessToken = await this.accessFor(tx, row.user_id);
          if (accessToken) return { accessToken, refreshToken: derived.token };
        }
      }

      await tx
        .updateTable('refresh_tokens')
        .set({ revoked_at: new Date() })
        .where('family_id', '=', row.family_id)
        .where('revoked_at', 'is', null)
        .execute();
      await audit(tx, {
        tenantId: row.tenant_id,
        actorUserId: row.user_id,
        action: 'auth.refresh_reuse_detected',
        target: `token_family:${row.family_id}`,
        ...meta,
      });
      return null; // commit the revocation, then reject
    });

    if (!result) throw new AppError('UNAUTHORIZED', INVALID_SESSION);
    return result;
  }

  private async accessFor(tx: Tx, userId: string): Promise<string | null> {
    const user = await tx
      .selectFrom('users')
      .select(['id', 'tenant_id', 'role', 'is_demo'])
      .where('id', '=', userId)
      .executeTakeFirst();
    return user
      ? this.tokens.signAccess({
          userId: user.id,
          tenantId: user.tenant_id,
          role: user.role,
          isDemo: user.is_demo,
        })
      : null;
  }

  private async rotate(
    tx: Tx,
    userId: string,
    familyId: string,
    parentId: string,
    parentToken: string,
    meta: ClientMeta,
  ) {
    const user = await tx
      .selectFrom('users')
      .select(['id', 'tenant_id'])
      .where('id', '=', userId)
      .executeTakeFirst();
    if (!user) return null;
    const refreshToken = await this.issueRefresh(
      tx,
      { id: user.id, tenantId: user.tenant_id },
      familyId,
      parentId,
      meta,
      parentToken,
    );
    const accessToken = await this.accessFor(tx, userId);
    return accessToken ? { accessToken, refreshToken } : null;
  }

  async logout(token: string | undefined, meta: ClientMeta): Promise<void> {
    if (!token) return;
    const { rows } = await sql<{ user_id: string; tenant_id: string | null; family_id: string }>`
      SELECT user_id, tenant_id, family_id FROM auth_refresh_by_hash(${hashRefreshToken(token)})`.execute(
      this.db,
    );
    const row = rows[0];
    if (!row) return;
    await withContext(this.db, { tenantId: row.tenant_id, userId: row.user_id }, async (tx) => {
      await tx
        .updateTable('refresh_tokens')
        .set({ revoked_at: new Date() })
        .where('family_id', '=', row.family_id)
        .where('revoked_at', 'is', null)
        .execute();
      await audit(tx, {
        tenantId: row.tenant_id,
        actorUserId: row.user_id,
        action: 'auth.logout',
        ...meta,
      });
    });
  }

  async me(userId: string, tenantId: string | null): Promise<MeResponse> {
    return withContext(this.db, { tenantId, userId }, async (tx) => {
      const u = await tx
        .selectFrom('users')
        .select(['id', 'email', 'role', 'tenant_id', 'is_demo'])
        .where('id', '=', userId)
        .executeTakeFirst();
      if (!u) throw new AppError('UNAUTHORIZED', INVALID_SESSION);
      const t = u.tenant_id
        ? await tx
            .selectFrom('tenants')
            .select(['id', 'name', 'slug', 'timezone'])
            .where('id', '=', u.tenant_id)
            .executeTakeFirst()
        : undefined;
      return {
        user: {
          id: u.id,
          email: u.email,
          role: u.role,
          tenantId: u.tenant_id,
          ...(u.is_demo ? { isDemo: true } : {}),
        },
        tenant: t ?? null,
      };
    });
  }
}
