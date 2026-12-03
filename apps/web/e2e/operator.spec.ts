import { expect, test } from './fixtures';
import { expectAccessible, THEMES, useTheme } from './helpers';

for (const theme of THEMES) {
  test(`operator (${theme}): reason first, merchants table, drill-down`, async ({
    operator: page,
  }) => {
    await useTheme(page, theme);
    await page.goto('/operator');
    await expect(page.getByRole('button', { name: 'Show merchants' })).toBeDisabled();
    await page.getByLabel(/why are you looking/i).fill('e2e weekly review');
    await page.getByRole('button', { name: 'Show merchants' }).click();
    await expect(page.getByText(/Recovered for all merchants/)).toBeVisible();
    await expectAccessible(page);
    await page.locator('tbody tr').first().click();
    await expect(page.getByText('Read-only. No customer details are shown here.')).toBeVisible();
    await expectAccessible(page);
  });
}

test('operator: reset demo store', async ({ operator: page }) => {
  await page.goto('/operator');
  await page.getByLabel(/why are you looking/i).fill('e2e reset');
  await page.getByRole('button', { name: 'Reset demo store' }).click();
  await expect(page.getByText('Demo store reset to its seeded state.')).toBeVisible({
    timeout: 45_000,
  });
});
