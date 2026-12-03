import { expect, test } from './fixtures';
import { expectAccessible, THEMES, useTheme } from './helpers';

const URLS = [
  '/app',
  '/app/recovery',
  '/app/conversations',
  '/app/closers',
  '/app/wallet',
  '/app/incrementality',
  '/app/integrations',
  '/app/settings',
];
const CARD_LISTS: [string, string][] = [
  ['/app/recovery', 'Recovery journeys'],
  ['/app/closers', 'Closer queue'],
  ['/app/integrations', 'Webhook events'],
];

for (const theme of THEMES) {
  test(`mobile (${theme}): drawer nav, card lists, no horizontal scroll, axe on every page`, async ({
    merchant: page,
  }) => {
    await useTheme(page, theme);
    await page.goto('/app');
    await page.getByRole('button', { name: 'Open navigation' }).click();
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
    await page.keyboard.press('Escape');
    for (const url of URLS) {
      await page.goto(url);
      await page.waitForLoadState('networkidle');
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow, url).toBeLessThanOrEqual(1);
      await expectAccessible(page);
    }
    for (const [url, name] of CARD_LISTS) {
      await page.goto(url);
      await expect(page.getByRole('list', { name })).toBeVisible();
      await expect(page.locator('table')).toHaveCount(0);
    }
  });
}

test('mobile: operator merchants are a card list', async ({ operator: page }) => {
  await page.goto('/operator');
  await page.getByLabel(/why are you looking/i).fill('e2e mobile review');
  await page.getByRole('button', { name: 'Show merchants' }).click();
  await expect(page.getByRole('list', { name: 'Merchants' })).toBeVisible();
  await expect(page.locator('table')).toHaveCount(0);
  await expectAccessible(page);
});
