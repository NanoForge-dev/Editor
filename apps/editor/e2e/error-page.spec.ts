import { expect, test } from './test';

test('an unknown page says so and leads back to the projects', async ({ page }) => {
  await page.goto('/does-not-exist');
  await expect(page.getByRole('heading', { name: "This page doesn't exist" })).toBeVisible();
  await expect(page).toHaveTitle('Page not found — NanoForge');
  await page.getByRole('button', { name: 'Back to projects' }).click();
  await page.waitForURL((url) => url.pathname === '/');
  await expect(page.getByLabel('Project folder')).toBeVisible();
  await expect(page.getByRole('heading', { name: "This page doesn't exist" })).toHaveCount(0);
});

test.describe('on a light system', () => {
  test.use({ colorScheme: 'light' });

  test('the error page takes the light theme', async ({ page }) => {
    await page.goto('/does-not-exist');
    await expect(page.getByRole('heading', { name: "This page doesn't exist" })).toBeVisible();
    /** `nanoforgeLight.colors.bg` (#dfe3ea). */
    await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(223, 227, 234)');
  });
});
