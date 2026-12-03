import { test as base, type Browser, type Page } from '@playwright/test';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * One login per role for the whole run (no loosening of the auth rate limit).
 * global-setup saves a storageState per role; each test starts from the latest one and saves it
 * back, because the refresh cookie rotates on use and replaying an old one revokes the family.
 * Workers = 1, so tests never hold the same session at the same time.
 */
export type Role = 'merchant' | 'operator';
const HERE = dirname(fileURLToPath(import.meta.url));
export const statePath = (role: Role) => resolve(HERE, '.auth', `${role}.json`);

export async function saveLogin(browser: Browser, baseURL: string, role: Role) {
  const ctx = await browser.newContext({ baseURL });
  const page = await ctx.newPage();
  await page.goto('/login');
  const status = await page.evaluate(
    (as) =>
      fetch('/api/v1/auth/demo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ as }),
      }).then((r) => r.status),
    role,
  );
  if (status !== 200) throw new Error(`demo login ${role}: ${status}`);
  mkdirSync(dirname(statePath(role)), { recursive: true });
  await ctx.storageState({ path: statePath(role) });
  await ctx.close();
}

async function rolePage(
  browser: Browser,
  role: Role,
  use: (p: Page) => Promise<void>,
  opts: Parameters<Browser['newContext']>[0],
) {
  if (!existsSync(statePath(role))) throw new Error(`no saved ${role} session (global-setup)`);
  const ctx = await browser.newContext({ ...opts, storageState: statePath(role) });
  const page = await ctx.newPage();
  try {
    await use(page);
  } finally {
    await ctx.storageState({ path: statePath(role) }); // carry the rotated refresh cookie forward
    await ctx.close();
  }
}

export const test = base.extend<{ merchant: Page; operator: Page }>({
  merchant: async (
    {
      browser,
      contextOptions,
      viewport,
      isMobile,
      hasTouch,
      userAgent,
      deviceScaleFactor,
      baseURL,
    },
    use,
  ) =>
    rolePage(browser, 'merchant', use, {
      ...contextOptions,
      viewport,
      isMobile,
      hasTouch,
      userAgent,
      deviceScaleFactor,
      baseURL,
    }),
  operator: async (
    {
      browser,
      contextOptions,
      viewport,
      isMobile,
      hasTouch,
      userAgent,
      deviceScaleFactor,
      baseURL,
    },
    use,
  ) =>
    rolePage(browser, 'operator', use, {
      ...contextOptions,
      viewport,
      isMobile,
      hasTouch,
      userAgent,
      deviceScaleFactor,
      baseURL,
    }),
});
export { expect } from '@playwright/test';
