import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { linkBaseFrom } from '../../api/src/lib/links';
import { expect, type Page } from '@playwright/test';

export type Theme = 'light' | 'dark';
export const THEMES: Theme[] = ['light', 'dark'];

/** Pin the theme before any page script runs (same key the app's head script reads). */
export async function useTheme(page: Page, theme: Theme) {
  await page.addInitScript((t) => localStorage.setItem('ros-theme', t), theme);
}

export async function tryAs(page: Page, who: 'merchant' | 'operator') {
  await page.goto('/');
  await page
    .getByRole('button', { name: who === 'merchant' ? 'Try as merchant' : 'Try as operator' })
    .click();
  await page.waitForURL(who === 'merchant' ? '**/app' : '**/operator');
}

/** No serious or critical accessibility violations (WCAG 2.1 AA rules). */
export async function expectAccessible(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(
    bad.flatMap((v) =>
      v.nodes.map(
        (n) => `${v.id} ${n.target.join(' ')} ${(n.any[0]?.message ?? '').slice(0, 120)}`,
      ),
    ),
  ).toEqual([]);
}

/**
 * The base the API puts in tracked links, resolved exactly like the API does
 * (LINK_BASE_URL, else APP_URL, else the env default): process env first, then apps/api/.env.
 */
export function configuredLinkBase(): string {
  const file = fileURLToPath(new URL('../../api/.env', import.meta.url));
  const fromFile: Record<string, string> = {};
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const m = /^\s*(LINK_BASE_URL|APP_URL)\s*=\s*(.*?)\s*$/.exec(line);
      if (m) fromFile[m[1]!] = m[2]!.replace(/^["']|["']$/g, '');
    }
  }
  const pick = (k: 'LINK_BASE_URL' | 'APP_URL') => process.env[k] || fromFile[k] || undefined;
  return linkBaseFrom({
    LINK_BASE_URL: pick('LINK_BASE_URL'),
    APP_URL: pick('APP_URL') ?? 'http://localhost:3000',
  });
}
