import { expect, test } from './test';

test('the trust prompt takes focus and reads its warning', async ({ page }) => {
  /** A relative path always asks. */
  await page.goto('/load?path=pong');
  const title = page.getByRole('heading', { name: 'Open pong?', level: 1 });
  await expect(title).toBeFocused();
  await expect(title).toHaveAccessibleDescription(/lets the editor run its code/);
});

test('an error that replaces the loading view takes focus', async ({ page }) => {
  await page.goto('/load?path=missing-folder');
  await page.getByRole('button', { name: 'Open in restricted mode', exact: true }).click();
  const title = page.getByRole('heading', { name: 'No project folder at missing-folder' });
  await expect(title).toBeFocused();
  await expect(title).toHaveAccessibleDescription(/Check the path/);
});

test('the error of a project page takes focus', async ({ page }) => {
  await page.goto('/project/not-a-project');
  /** Its wording is the project page's: only the heading is checked. */
  await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
});
