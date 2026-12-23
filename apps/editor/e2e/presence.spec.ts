import { expandFolders, openProject, resetLayout, saved, showPanel } from './helpers';
import { type Page, expect, test } from './test';

/**
 * Presence (ADR 0008) between two sessions of the local editor. Every session of a local editor
 * is the same user until guests come (Editor #365): the other session shows as another of your
 * tabs. Users, names and announcements are in the unit tests of `packages/project` (a hosted
 * server with two users) and `apps/editor` (the announcer).
 */
const MAIN = 'apps/client/src/main.ts';

const editorLines = (page: Page) => page.locator('.monaco-editor .view-lines').first();

const openMain = async (page: Page) => {
  await showPanel(page, 'Files');
  await expandFolders(page, 'apps', 'client', 'src');
  await page
    .getByRole('tree', { name: 'Project files' })
    .getByRole('treeitem', { name: /^main\.ts\b/ })
    .dblclick();
  await expect(editorLines(page)).toContainText('NanoforgeFactory', { timeout: 30_000 });
};

const entity = (page: Page, name: RegExp) =>
  page.getByRole('tree', { name: 'Entities' }).getByRole('treeitem', { name });

test('two tabs see each other’s file, cursor and entity, until one closes', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  await openProject(page, 'pong');
  await page.waitForURL(/\/project\//);
  await resetLayout(page);
  const people = page.getByRole('list', { name: 'People on this project' });
  await expect(people).toBeHidden();

  const session = await browser.newContext({
    viewport: { width: 1440, height: 860 },
    colorScheme: 'dark',
  });
  const other = await session.newPage();
  await openProject(other, 'pong');
  await other.waitForURL(/\/project\//);
  await expect(people).toContainText(/You\s?: this tab; no file open/);

  await openMain(other);
  await editorLines(other).click();
  await expect(people).toContainText(`this tab; ${MAIN}, line`);

  /** In a split editor, the focus going back to the left group keeps its file told. */
  await other.keyboard.press('Control+Backslash');
  const group = (index: number) =>
    other
      .getByRole('region', { name: `Editor group ${index}` })
      .locator('.monaco-editor .view-lines');
  await group(2).click();
  await group(1).click();
  await other.waitForTimeout(500);
  await expect(people).toContainText(`this tab; ${MAIN}, line`);
  await other
    .getByRole('region', { name: 'Editor group 2' })
    .getByRole('button', { name: /^Close main\.ts/ })
    .click();
  await expect(other.getByRole('region', { name: /Editor group/ })).toHaveCount(1);

  await showPanel(page, 'Files');
  await expandFolders(page, 'apps', 'client', 'src');
  await expect(
    page.getByRole('treeitem', { name: /^main\.ts\b.*open in another of your tabs/ }),
  ).toBeVisible();

  await openMain(page);
  await expect(page.locator('.nf-presence-label')).toHaveText('You (another tab)');

  await showPanel(other, 'Hierarchy');
  await entity(other, /^ball\b/).click();
  await showPanel(page, 'Hierarchy');
  await expect(entity(page, /^ball\b.*edited in another of your tabs/)).toBeVisible();
  await expect(people).toContainText(`entity ball in ${MAIN}`);

  await session.close();
  await expect(people).toBeHidden();
  await expect(page.locator('.nf-presence-label')).toHaveCount(0);
  await expect(entity(page, /^ball\b/)).not.toContainText('edited in another');

  await resetLayout(page);
  await saved(page);
});
