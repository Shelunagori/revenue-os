import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { linkBaseFrom, seedPlatform } from '../src/seed/generator.js';
import { loadEnv } from '../src/env.js';
import {
  ENCRYPTION_KEY,
  makeApp,
  ownerQuery,
  PII_PEPPER,
  resetDb,
  testDb,
  testEnv,
} from './helpers.js';

// Tracked recovery links go to shoppers' phones: they must use the public base URL from env,
// never a developer's localhost (review item 1).
const PUBLIC = 'https://app.revenue-os.test';
const NOW = new Date('2026-12-01T18:00:00Z');
let app: FastifyInstance;

describe('tracked links use the public base URL', () => {
  it('link base = LINK_BASE_URL, else the public web origin (APP_URL); never the API/webhook origin', () => {
    expect(linkBaseFrom(testEnv({ APP_URL: PUBLIC }))).toBe(PUBLIC);
    expect(
      linkBaseFrom(testEnv({ APP_URL: PUBLIC, LINK_BASE_URL: 'https://go.example.com' })),
    ).toBe('https://go.example.com');
  });

  it('production refuses to start with a localhost link base', () => {
    const prod = {
      ...process.env,
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://u:p@db.example.com/x',
      JWT_SECRET: 'x'.repeat(32),
      ENCRYPTION_KEY,
      PII_PEPPER,
    };
    expect(() => loadEnv({ ...prod, APP_URL: 'http://localhost:3000' })).toThrow(
      /LINK_BASE_URL|APP_URL/,
    );
    expect(() =>
      loadEnv({
        ...prod,
        APP_URL: 'http://localhost:3000',
        LINK_BASE_URL: 'http://127.0.0.1:4000',
      }),
    ).toThrow(/LINK_BASE_URL/);
  });

  describe('seeded and displayed bodies', () => {
    beforeAll(async () => {
      await resetDb();
      await seedPlatform(
        testDb(),
        {
          merchants: 2,
          checkouts: 200,
          seed: 11,
          now: NOW,
          piiPepper: PII_PEPPER,
          encryptionKey: ENCRYPTION_KEY,
        },
        linkBaseFrom(testEnv({ APP_URL: PUBLIC })),
      );
      app = await makeApp({ APP_URL: PUBLIC }, { clock: () => NOW });
    }, 120_000);
    afterAll(async () => app?.close());

    it('no stored message body contains localhost; links point at the public base', async () => {
      const r = (
        await ownerQuery(
          `SELECT count(*) FILTER (WHERE body ILIKE '%localhost%' OR body LIKE '%127.0.0.1%')::int AS bad,
                                          count(*) FILTER (WHERE body LIKE '%' || $1 || '/r/%')::int AS ok FROM outbound_messages`,
          [PUBLIC],
        )
      ).rows[0];
      expect(r.bad).toBe(0);
      expect(r.ok).toBeGreaterThan(0);
    });

    it('no displayed body (journey drawer, conversation thread) contains localhost', async () => {
      const login = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/demo',
        payload: { as: 'merchant' },
      });
      const auth = { authorization: `Bearer ${login.json().accessToken}` };
      const convos = (
        await app.inject({
          method: 'GET',
          url: '/api/v1/conversations?limit=25&range=90d',
          headers: auth,
        })
      ).json();
      expect(convos.items.length).toBeGreaterThan(0);
      const bodies: string[] = [];
      for (const c of convos.items.slice(0, 10)) {
        const t = (
          await app.inject({ method: 'GET', url: `/api/v1/conversations/${c.id}`, headers: auth })
        ).json();
        const j = (
          await app.inject({ method: 'GET', url: `/api/v1/journeys/${c.id}`, headers: auth })
        ).json();
        bodies.push(JSON.stringify(t), JSON.stringify(j), c.preview ?? '');
      }
      expect(bodies.join('\n')).not.toMatch(/localhost|127\.0\.0\.1/);
      expect(bodies.join('\n')).toContain(`${PUBLIC}/r/`);
    });
  });
});
