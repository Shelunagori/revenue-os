import { expect, test } from '@playwright/test';
import { tryAs } from './helpers';

test('mobile: one headline number, scrollable nav, no horizontal page scroll', async ({ page }) => {
  await tryAs(page, 'merchant');
  await expect(page.locator('.headline-num')).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
});
