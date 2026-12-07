import { expect, test } from './test';

test('the trust prompt takes focus and reads its warning', async ({ page }) => {
  /** A relative path always asks. */
  await page.goto('/load?path=pong');
  const title = page.getByRole('heading', { name: 'Open pong?', level: 1 });
  await expect(title).toBeFocused();
  await expect(title).toHaveAccessibleDescription(/lets the editor run its code/);
});

test('an error that replaces the trust prompt takes focus', async ({ page }) => {
  await page.route('**/rpc/projects.open', (route) => route.abort());
  await page.goto('/load?path=pong');
  await page.getByRole('button', { name: 'Open in restricted mode', exact: true }).click();
  const title = page.getByRole('heading', { name: 'pong could not be opened' });
  await expect(title).toBeFocused();
  await expect(title).toHaveAccessibleDescription(/Try again/);
});

test('a missing folder says so without asking to trust it', async ({ page }) => {
  await page.goto('/load?path=missing-folder');
  const title = page.getByRole('heading', { name: 'No project folder at missing-folder' });
  await expect(title).toBeFocused();
  await expect(title).toHaveAccessibleDescription(
    /Check the path.*No project directory at missing-folder/,
  );
  await expect(page.getByRole('button', { name: 'Trust and open' })).toHaveCount(0);
});

test('the error of a project page takes focus', async ({ page }) => {
  await page.goto('/project/not-a-project');
  /** Its wording is the project page's: only the heading is checked. */
  await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
});

test('a failed new project keeps its dialog and the focus', async ({ page }) => {
  await page.goto('/');
  /** Slow enough for the old dialog to close while the request runs. */
  await page.route('**/rpc/projects.create', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.continue();
  });
  await page.getByRole('button', { name: 'New project', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New project' });
  /** The e2e workspace has a pong folder: nf new refuses it. */
  await dialog.getByPlaceholder('my-game').fill('pong');
  const submit = dialog.getByRole('button', { name: 'Create project' });
  await submit.click();
  /** Closing while the project is made would leave the request running. */
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('alert')).toContainText('A folder named pong already exists');
  await expect(dialog.getByPlaceholder('my-game')).toHaveValue('pong');
  await expect(submit).toBeFocused();
});
