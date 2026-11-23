import { openProject, saved } from './helpers';
import { type Page, expect, test } from './test';

const files = (page: Page) => page.getByRole('tree', { name: 'Project files' });
const view = (page: Page) => page.getByRole('button', { name: 'View', exact: true }).click();
const hiddenFiles = (page: Page) =>
  page.getByRole('menuitemcheckbox', { name: 'Show hidden files' });

test('view menu toggles show their on or off state', async ({ page }) => {
  await openProject(page, 'pong');
  await page.waitForURL(/\/project\//);
  const prettierrc = files(page).getByRole('treeitem', { name: /^\.prettierrc/ });
  await expect(files(page).getByRole('treeitem', { name: 'apps', exact: true })).toBeVisible();
  await expect(prettierrc).toHaveCount(0);

  await view(page);
  await expect(page.getByRole('menuitemcheckbox', { name: 'Dark theme' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(hiddenFiles(page)).toHaveAttribute('aria-checked', 'false');
  await hiddenFiles(page).click();
  await expect(prettierrc).toBeVisible();

  await view(page);
  await expect(hiddenFiles(page)).toHaveAttribute('aria-checked', 'true');
  await hiddenFiles(page).click();
  await expect(prettierrc).toHaveCount(0);
  await saved(page);
});
