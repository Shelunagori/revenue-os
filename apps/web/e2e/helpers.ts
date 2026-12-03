import AxeBuilder from '@axe-core/playwright';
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
