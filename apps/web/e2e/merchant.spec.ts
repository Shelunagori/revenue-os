import { expect, test } from './fixtures';
import { configuredLinkBase, expectAccessible, THEMES, tryAs, useTheme } from './helpers';

const PAGES: [string, string][] = [
  ['Recovery', '/app/recovery'],
  ['Conversations', '/app/conversations'],
  ['Closer queue', '/app/closers'],
  ['Wallet & billing', '/app/wallet'],
  ['Incrementality', '/app/incrementality'],
  ['Integrations', '/app/integrations'],
  ['Settings', '/app/settings'],
];

for (const theme of THEMES) {
  test.describe(`merchant demo (${theme})`, () => {
    test('landing → overview via the demo button, accessible, theme applied without flash', async ({
      page,
    }) => {
      await useTheme(page, theme);
      await page.goto('/');
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(
        page.getByRole('heading', { name: 'Bring back the shoppers who almost bought.' }),
      ).toBeVisible();
      await expectAccessible(page);
      await tryAs(page, 'merchant'); // the one real login: the button itself is under test
      await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
      await expect(page.getByText('Incremental lift · last 30 days')).toBeVisible();
      await expect(page.getByText('Needs attention')).toBeVisible();
      await expectAccessible(page);
    });

    test('every page loads from the sidebar and passes axe', async ({ merchant: page }) => {
      await useTheme(page, theme);
      await page.goto('/app');
      for (const [name, url] of PAGES) {
        await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name }).click();
        await page.waitForURL(`**${url}`);
        await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible();
        await page.waitForLoadState('networkidle');
        await expectAccessible(page);
      }
    });
  });
}

test('recovery: tabs and filters live in the URL; a row opens the timeline drawer', async ({
  merchant: page,
}) => {
  await page.goto('/app/recovery');
  await page.getByRole('tab', { name: /Recovered/ }).click();
  await expect(page).toHaveURL(/tab=recovered/);
  await page.locator('tbody tr').first().click();
  const drawer = page.getByRole('dialog');
  await expect(drawer.getByText('Cart abandoned')).toBeVisible();
  await expect(page).toHaveURL(/open=/);
  await expectAccessible(page);

  // an open journey: inside the window the step can be fast-forwarded; in quiet
  // hours the drawer warns first and offers the demo preview instead (any hour)
  await page.goto('/app/recovery?tab=in_progress');
  await page.locator('tbody tr').first().click();
  const ff = drawer.getByRole('button', { name: 'Fast-forward step' });
  const pv = drawer.getByRole('button', { name: 'Preview at 9:00 AM their time' });
  await expect(ff.or(pv)).toBeVisible();
  if (await pv.isVisible()) {
    await expect(drawer.getByRole('note')).toContainText('next step opens');
    await expect(drawer.getByText('Skipped ahead (demo)')).toHaveCount(0);
  }
  await expectAccessible(page);
});

test('pagination: next page then back returns the same first row', async ({ merchant: page }) => {
  await page.goto('/app/recovery?range=90d');
  const first = await page.locator('tbody tr').first().textContent();
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page).toHaveURL(/cursor=/);
  await expect(page.locator('tbody tr').first()).not.toHaveText(first!);
  await page.getByRole('button', { name: 'Previous page' }).click();
  await expect(page.locator('tbody tr').first()).toHaveText(first!);
});

test('conversations: opens a real conversation; the AI call starts with the disclosure', async ({
  merchant: page,
}) => {
  await page.goto('/app/conversations?outcome=talked&range=30d');
  await expect(page.getByText(/automated assistant/).first()).toBeVisible();
  await expect(page.getByText('No reply yet')).toHaveCount(0);
  await expect(page.getByText('Shopper', { exact: true }).first()).toBeVisible(); // the shopper's own words
});

test('tracked links in texts use the configured public base (LINK_BASE_URL / APP_URL), never the API host', async ({
  merchant: page,
}) => {
  // compare with the configured base, not the port this run happens to serve on
  const base = configuredLinkBase();
  expect(base).not.toMatch(/:4\d{3}$/);
  await page.goto('/app/conversations?channel=sms&range=30d');
  const thread = page.getByRole('region', { name: 'Thread' });
  await expect(thread.getByText(`${base}/r/`).first()).toBeVisible();
  await expect(thread).not.toContainText(/:4\d{3}\/r\//);
});

test('closers: claiming reveals the phone inside the call window, and is refused in plain words outside it', async ({
  merchant: page,
}) => {
  await page.goto('/app/closers');
  const claims = page.getByRole('button', { name: /^Claim call/ });
  await expect(claims.first()).toBeVisible();
  // Open windows come first and use the primary button; whether one is open depends on the hour.
  if (await claims.first().evaluate((b) => b.classList.contains('btn-primary'))) {
    await claims.first().click();
    await expect(page.getByRole('dialog').getByText(/\+\d{10,15}/)).toBeVisible();
  } else {
    await claims.first().click();
    // filter by text: Next's (empty) route announcer is also role="alert"
    await expect(
      page
        .getByRole('alert')
        .filter({ hasText: "outside 9 am to 9 pm in the shopper's time zone" }),
    ).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  }
});

test('integrations: a failed webhook replays cleanly', async ({ merchant: page }) => {
  await page.goto('/app/integrations?status=failed');
  await page.getByRole('button', { name: 'Replay' }).first().click();
  await expect(page.getByText(/Replayed\./)).toBeVisible();
});

test('settings are locked in the demo store', async ({ merchant: page }) => {
  await page.goto('/app/settings');
  await expect(page.getByText(/changes are turned off in the demo store/i)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save settings' })).toBeDisabled();
});

test('old routes redirect', async ({ merchant: page }) => {
  await page.goto('/app/journeys');
  await page.waitForURL('**/app/recovery');
  await page.goto('/app/billing');
  await page.waitForURL('**/app/wallet');
});
