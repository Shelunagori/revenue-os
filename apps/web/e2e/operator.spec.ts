import { expect, test } from '@playwright/test';
import { expectAccessible, tryAs } from './helpers';

test('operator: reason first, merchants, drill-down, reset demo', async ({ page }) => {
  await tryAs(page, 'operator');
  await expect(page.getByRole('button', { name: 'Show merchants' })).toBeDisabled();
  await page.getByLabel(/why are you looking/i).fill('e2e weekly review');
  await page.getByRole('button', { name: 'Show merchants' }).click();
  await expect(page.getByText(/Recovered for all merchants/)).toBeVisible();
  await expectAccessible(page);
  await page.locator('tbody button').first().click();
  await expect(page.getByText('Read-only. No customer details are shown here.')).toBeVisible();
  await page.getByRole('button', { name: 'Reset demo store' }).click();
  await expect(page.getByText('Demo store reset to its seeded state.')).toBeVisible({
    timeout: 45_000,
  });
});
