import { expect, test } from '@playwright/test';
import { expectAccessible, THEMES, useTheme } from './helpers';

// Public page: no login fixture. Runs in both the desktop and the mobile project
// (the mobile project only matches mobile.spec.ts, so the phone cases set their own viewport).

for (const theme of THEMES) {
  test(`architecture (${theme}): renders without login, axe clean on desktop`, async ({ page }) => {
    await useTheme(page, theme);
    await page.goto('/architecture');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Revenue OS');
    for (const h of [
      'How a cart moves through the system',
      'Guarantees, and the tests that prove them',
      'Implemented, simulated, planned',
      'Measured numbers',
      'Bugs found on a live Shopify store',
      'Where it runs',
    ]) {
      await expect(page.getByRole('heading', { level: 2, name: h })).toBeVisible();
    }
    await expect(page.getByText('Illustration of the real flow, not a live run')).toBeVisible();
    await expect(page.getByTestId('facts-stamp')).toContainText('Measured on');
    await expect(page.getByRole('button', { name: 'Try the demo' })).toBeVisible();
    await expectAccessible(page);
  });

  test(`architecture (${theme}): phone layout is a stacked list, no horizontal scroll, axe clean`, async ({
    page,
  }) => {
    await useTheme(page, theme);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/architecture');
    await expect(page.getByRole('list', { name: 'System components' })).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    await expectAccessible(page);
  });
}

test('architecture: scenario stepping with next / prev / jump, and tabs reset to step 1', async ({
  page,
}) => {
  await page.goto('/architecture');
  const count = page.getByTestId('step-count');
  const text = page.getByTestId('step-text');
  await expect(count).toHaveText('Step 1 of 6');
  await expect(page.getByRole('button', { name: 'Previous step' })).toBeDisabled();

  await page.getByRole('button', { name: 'Next step' }).click();
  await expect(count).toHaveText('Step 2 of 6');
  await expect(text).toContainText('gate finds text consent');
  await expect(page.locator('[data-node="gate"][data-active]')).toHaveCount(1);

  await page.getByRole('button', { name: 'Previous step' }).click();
  await expect(count).toHaveText('Step 1 of 6');

  await page.getByRole('button', { name: /fee \(15% in the demo store\)/ }).click();
  await expect(count).toHaveText('Step 6 of 6');
  await expect(page.getByRole('button', { name: 'Next step' })).toBeDisabled();
  await expect(page.locator('[data-node="ledger"][data-active]')).toHaveCount(1);

  await page.getByRole('tab', { name: 'Shopper replies STOP' }).click();
  await expect(count).toHaveText('Step 1 of 4');
  await expect(text).toContainText('replies STOP');

  await page.getByRole('tab', { name: 'Holdout' }).click();
  await expect(count).toHaveText('Step 1 of 3');
});

test('architecture: play advances by itself and pause stops it', async ({ page }) => {
  await page.clock.install();
  await page.goto('/architecture');
  await page.getByRole('tab', { name: 'Holdout' }).click();
  await page.getByRole('button', { name: 'Play' }).click();
  await page.clock.runFor(3000);
  await expect(page.getByTestId('step-count')).toHaveText('Step 2 of 3');
  await page.getByRole('button', { name: 'Pause' }).click();
  await page.clock.runFor(6000);
  await expect(page.getByTestId('step-count')).toHaveText('Step 2 of 3');
});

test('architecture: reduced motion shows static steps, nothing animates', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/architecture');
  const diagram = page.getByTestId('system-diagram');
  await expect(diagram).toHaveAttribute('data-motion', 'reduced');
  await page.getByRole('button', { name: 'Next step' }).click();
  await expect(page.locator('.arch-flow, .arch-pulse')).toHaveCount(0);
  // every step stays readable as a list
  await expect(page.getByRole('list', { name: /All steps/ }).getByRole('listitem')).toHaveCount(6);

  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(diagram).toHaveAttribute('data-motion', 'full');
  await expect(page.locator('.arch-flow').first()).toBeAttached();
});
