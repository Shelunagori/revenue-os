import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { PlatformAccessQuery, type PlatformTenantsResponse } from '@revenue-os/shared';
import type { Db } from '../../db/client.js';
import { AppError, parse } from '../../lib/errors.js';

/**
 * The only cross-tenant surface. Guarded twice: the route requires the
 * platform_admin JWT role, and the SECURITY DEFINER function re-checks the actor
 * in the database and writes the audit row in the same transaction.
 */
export async function platformRoutes(app: FastifyInstance, { db }: { db: Db }): Promise<void> {
  app.get(
    '/tenants',
    { preHandler: app.requireRole('platform_admin') },
    async (req): Promise<PlatformTenantsResponse> => {
      const { reason } = parse(PlatformAccessQuery, req.query);
      try {
        const { rows } = await sql<{
          id: string;
          name: string;
          slug: string;
          user_count: string;
          created_at: Date;
        }>`
        SELECT * FROM platform_list_tenants(${req.auth!.userId}, ${reason}, ${req.ip ?? null}, ${req.headers['user-agent'] ?? null})
      `.execute(db);
        return {
          tenants: rows.map((r) => ({
            id: r.id,
            name: r.name,
            slug: r.slug,
            userCount: Number(r.user_count),
            createdAt: r.created_at.toISOString(),
          })),
        };
      } catch (e) {
        if ((e as { code?: string }).code === '42501')
          throw new AppError('FORBIDDEN', 'Platform access denied');
        throw e;
      }
    },
  );
}
