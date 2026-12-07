import { openProject, resetLayout, saved } from './helpers';
import { type Page, expect, test } from './test';

const files = (page: Page) => page.getByRole('tree', { name: 'Project files' });
/** The View menu trigger, whatever its role (a button, or a menubar item). */
const view = (page: Page) =>
  page
    .locator('[aria-label="Main menu"] [aria-haspopup="menu"]')
    .filter({ hasText: /^View$/ })
    .click();
const hiddenFiles = (page: Page) =>
  page.getByRole('menuitemcheckbox', { name: 'Show hidden files' });

const open = async (page: Page) => {
  await openProject(page, 'pong');
  await page.waitForURL(/\/project\//);
  await expect(files(page).getByRole('treeitem', { name: 'apps', exact: true })).toBeVisible();
};

test('view menu toggles show their on or off state', async ({ page }) => {
  await open(page);
  const dotFolder = files(page).getByRole('treeitem', { name: /^\.nanoforge/ });
  await expect(dotFolder).toHaveCount(0);

  await view(page);
  await expect(page.getByRole('menuitemcheckbox', { name: 'Dark theme' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(hiddenFiles(page)).toHaveAttribute('aria-checked', 'false');
  await hiddenFiles(page).click();
  await expect(dotFolder).toBeVisible();

  await view(page);
  await expect(hiddenFiles(page)).toHaveAttribute('aria-checked', 'true');
  await hiddenFiles(page).click();
  await expect(dotFolder).toHaveCount(0);
  await saved(page);
});

test('shows hidden files as on before the Files panel loads, and toggles from the keyboard', async ({
  page,
}) => {
  await open(page);
  try {
    await view(page);
    await hiddenFiles(page).click();
    await page.getByRole('button', { name: 'Hide Files' }).click();
    await saved(page);
    await page.reload();
    await expect(page.getByRole('navigation', { name: /tool windows$/ }).first()).toBeVisible();
    await expect(files(page)).toHaveCount(0);

    await view(page);
    const toggle = hiddenFiles(page);
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    for (let step = 0; step < 20; step++) {
      if (await toggle.evaluate((element) => element === document.activeElement)) break;
      await page.keyboard.press('ArrowDown');
    }
    await expect(toggle).toBeFocused();
    await page.keyboard.press('Space');
    await view(page);
    await expect(hiddenFiles(page)).toHaveAttribute('aria-checked', 'false');
    await page.keyboard.press('Escape');
  } finally {
    /** Puts back what a failure may leave: hidden files shown, the Files slot hidden. */
    await page.keyboard.press('Escape');
    await view(page);
    if ((await hiddenFiles(page).getAttribute('aria-checked')) === 'true') {
      await hiddenFiles(page).click();
    } else {
      await page.keyboard.press('Escape');
    }
    await resetLayout(page);
    await saved(page);
  }
});
