// Screenshots of every page, light + dark, desktop + mobile → docs/screenshots/.
// Usage: BASE=http://localhost:3000 node scripts/screenshots.mjs [filter]
import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const BASE = process.env.BASE ?? 'http://localhost:3000';
const OUT = resolve(process.env.OUT ?? new URL('../../../docs/screenshots', import.meta.url).pathname);
const only = process.argv[2];
mkdirSync(OUT, { recursive: true });

const MERCHANT = [
  ['overview', '/app'],
  ['recovery', '/app/recovery'],
  ['recovery-drawer', '/app/recovery?open=first'],
  ['conversations', '/app/conversations'],
  ['closers', '/app/closers'],
  ['wallet', '/app/wallet'],
  ['incrementality', '/app/incrementality'],
  ['integrations', '/app/integrations'],
  ['settings', '/app/settings'],
];
const VIEWPORTS = { desktop: { width: 1440, height: 1000 }, mobile: { width: 390, height: 844 } };

async function login(page, as) {
  await page.goto(`${BASE}/login`);
  const r = await page.evaluate(async (as) => {
    const res = await fetch('/api/v1/auth/demo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ as }) });
    return res.status;
  }, as);
  if (r !== 200) throw new Error(`demo login ${as}: ${r}`);
}

async function shoot(browser, theme, vp, name, path, as) {
  // One login per role; carry the rotated refresh cookie forward (reusing an old one revokes the family).
  const ctx = await browser.newContext({ viewport: VIEWPORTS[vp], colorScheme: theme, deviceScaleFactor: 2, storageState: sessions[as] });
  await ctx.addInitScript((t) => localStorage.setItem('ros-theme', t), theme);
  const page = await ctx.newPage();
  if (!sessions[as]) await login(page, as);
  let target = path;
  if (path.includes('open=first')) {
    await page.goto(`${BASE}/app/recovery`);
    // a table row on desktop, a card on phones
    const row = page.locator('tbody tr, ul[aria-label="Recovery journeys"] > li').first();
    await row.waitFor();
    await row.click();
    await page.getByRole('dialog').waitFor();
  } else {
    await page.goto(`${BASE}${target}`);
  }
  await page.waitForLoadState('networkidle');
  if (new URL(page.url()).pathname === '/login' && path !== '/login') {
    // The auth refresh is rate limited per minute: wait it out, then log in again.
    await page.waitForTimeout(61_000);
    await login(page, as);
    await page.goto(`${BASE}${target}`);
    await page.waitForLoadState('networkidle');
  }
  await page.waitForTimeout(600);
  if (as === 'operator' && name === 'operator') {
    await page.getByLabel(/why are you looking/i).fill('weekly review');
    await page.getByRole('button', { name: /show merchants/i }).click();
    await page.getByRole('button', { name: /show merchants/i }).waitFor();
    await page.locator('tbody tr td, ul[aria-label="Merchants"] > li').first().waitFor();
    await page.waitForTimeout(400);
  }
  await page.screenshot({ path: `${OUT}/${name}-${theme}-${vp}.png`, fullPage: vp === 'mobile' && !name.includes('drawer') });
  sessions[as] = await ctx.storageState();
  await ctx.close();
}
const sessions = {};

const browser = await chromium.launch();
const jobs = [
  ...MERCHANT.map(([n, p]) => [n, p, 'merchant']),
  ['operator', '/operator', 'operator'],
  ['landing', '/', 'merchant'],
].filter(([n]) => !only || n.startsWith(only));
for (const [name, path, as] of jobs)
  for (const theme of ['light', 'dark'])
    for (const vp of Object.keys(VIEWPORTS)) {
      await shoot(browser, theme, vp, name, path, as);
      await new Promise((r) => setTimeout(r, 1500)); // stay under the auth refresh rate limit
      console.warn('✓', name, theme, vp);
    }
await browser.close();
