import { expect, test } from '@playwright/test';
import { expectAccessible, tryAs } from './helpers';

test.describe('merchant demo', () => {
  test('landing is accessible and leads into the store with one click', async ({ page }) => {
    await page.goto('/');
    await expect(
      page.getByRole('heading', { name: 'Bring back the shoppers who almost bought.' }),
    ).toBeVisible();
    await expectAccessible(page);
    await tryAs(page, 'merchant');
    await expect(page.getByText('Recovered this week')).toBeVisible();
    await expect(page.locator('.headline-num')).toHaveText(/^\$[\d,]+$/);
    await expect(page.getByText(/points (more|less) often/)).toBeVisible();
    await expectAccessible(page);
  });

  test('carts: open a journey and see its timeline', async ({ page }) => {
    await tryAs(page, 'merchant');
    await page.getByRole('link', { name: 'Carts' }).click();
    await expect(page.getByText('Carts we are working on right now')).toBeVisible();
    await page.locator('tbody tr').first().click();
    await expect(page.locator('ol li').first()).toBeVisible();
    await expect(page.getByText('Cart abandoned')).toBeVisible();
    await expectAccessible(page);
  });

  test('calls: a recent AI call opens with the automated-assistant disclosure', async ({
    page,
  }) => {
    await tryAs(page, 'merchant');
    await page.getByRole('link', { name: 'Calls' }).click();
    const calls = page.locator('ul button');
    await expect(calls.first()).toBeVisible();
    const n = Math.min(await calls.count(), 15);
    let found = false;
    for (let i = 0; i < n && !found; i++) {
      await calls.nth(i).click();
      found = await page
        .getByText(/automated assistant calling on behalf of/)
        .isVisible()
        .catch(() => false);
      if (!found) await page.waitForTimeout(300);
      found ||= await page
        .getByText(/automated assistant calling on behalf of/)
        .isVisible()
        .catch(() => false);
    }
    expect(found).toBe(true);
  });

  test('closers: claiming a task reveals the full phone number', async ({ page }) => {
    await tryAs(page, 'merchant');
    await page.getByRole('link', { name: 'Closers' }).click();
    await page.waitForURL('**/app/closers');
    await expect(page.getByText('Shoppers waiting for a call from your team')).toBeVisible();
    // wait for the queue to load (headline number replaces the placeholder)
    await expect(page.locator('.headline-num')).toHaveText(/^\d+$/);
    const waiting = Number(await page.locator('.headline-num').textContent());
    expect(waiting).toBeGreaterThan(0); // the seed always has closer tasks waiting
    await page
      .getByRole('button', { name: /^Claim/ })
      .first()
      .click();
    await expect(page.getByText(/^\+\d{10,15}$/)).toBeVisible();
  });

  test('billing and settings: plain-language wallet, locked demo settings', async ({ page }) => {
    await tryAs(page, 'merchant');
    await page.getByRole('link', { name: 'Billing' }).click();
    await expect(page.getByText('Wallet balance')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Is it working?' })).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('link', { name: 'Settings' }).click();
    await expect(page.getByText(/changes are turned off in the demo store/i)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save settings' })).toBeDisabled();
  });
});
