import { type Page, expect } from '@playwright/test';

/**
 * Waits until the editor has saved everything that outlives the test (the layout, panel states,
 * settings and their account push): the page's `data-nf-saved`. Two frames first, so a save the
 * last action starts is counted.
 */
export const saved = async (page: Page): Promise<void> => {
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  await expect(page.locator('html[data-nf-saved="true"]')).toHaveCount(1, { timeout: 15_000 });
};

/** Stops the game when one plays (the page may already be closed: then nothing plays). */
export const stopGame = async (page: Page): Promise<void> => {
  const run = page.getByRole('toolbar', { name: 'Run' });
  const stop = run.getByRole('button', { name: /^Stop/ });
  if (!(await stop.isVisible().catch(() => false))) return;
  await stop.click({ timeout: 5_000 });
  await expect(run.getByRole('button', { name: /^Play/ })).toBeVisible({ timeout: 15_000 });
};

/**
 * Puts the saved layout of the project back to the default with every panel (tests reuse
 * projects, and expect the panels of the full layout).
 */
export const resetLayout = async (page: Page): Promise<void> => {
  await page.getByRole('menuitem', { name: 'View', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Layouts' }).click();
  await page.getByRole('menuitem', { name: 'All panels' }).click();
  await expect(page.getByText('Layout reset with all panels').last()).toBeVisible();
};

/** Expands folders of the Files tree, from the root (already expanded ones stay open). */
export const expandFolders = async (page: Page, ...folders: string[]): Promise<void> => {
  const tree = page.getByRole('tree', { name: 'Project files' });
  for (const folder of folders) {
    const row = tree.getByRole('treeitem', { name: folder, exact: true });
    await row.click();
    if ((await row.getAttribute('aria-expanded')) !== 'true')
      await page.keyboard.press('ArrowRight');
    await expect(row).toHaveAttribute('aria-expanded', 'true');
  }
};

/** A dock panel's icon in the tool window stripes. */
export const panelTab = (page: Page, name: string | RegExp) =>
  page
    .getByRole('navigation', { name: /tool windows$/ })
    .getByRole('tab', { name, exact: typeof name === 'string' });

/**
 * Shows a dock panel. Its icon is clicked only when the panel is not shown: a click on the
 * icon of a shown panel hides its dock.
 */
export const showPanel = async (page: Page, name: string | RegExp): Promise<void> => {
  const tab = panelTab(page, name);
  /** A panel the layout does not show (History, by default) opens from View › Panels. */
  if (typeof name === 'string' && !(await tab.count())) {
    await page.getByRole('menuitem', { name: 'View', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Panels' }).click();
    await page.getByRole('menuitem', { name, exact: true }).click();
  }
  await expect(tab).toBeVisible();
  if ((await tab.getAttribute('aria-selected')) !== 'true') await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
};

/**
 * Opens a project by its folder, as `nf editor <folder>` does: through `/load`, confirming the
 * prompt a folder that is not a recent project gets (a relative path always gets it).
 */
export const openProject = async (page: Page, path: string): Promise<void> => {
  await page.goto(`/load?path=${encodeURIComponent(path)}`);
  await page.getByRole('button', { name: 'Trust and open', exact: true }).click();
};

/** The settings RPC of the editor server, as the page's own session (account settings). */
const settingsRpc = async (page: Page, method: string, input: unknown) => {
  const response = await page.request.post(`/rpc/settings.${method}`, {
    headers: { 'content-type': 'application/json' },
    data: JSON.stringify(input),
  });
  const body = (await response.json()) as {
    result?: { revision: string | null; values: Record<string, unknown> };
  };
  return { ok: response.ok(), result: body.result };
};

/** An account setting as the editor server keeps it (`undefined`: not set). */
export const accountSetting = async (page: Page, key: string): Promise<unknown> =>
  (await settingsRpc(page, 'accountGet', null)).result?.values[key];

/**
 * Puts an account setting back (`undefined` removes it). Account settings outlive tests (and the
 * CI retry): a test that changes one reads it first, then puts it back. Written on the server
 * directly, so nothing waits for the page's debounced push.
 */
export const putBackAccountSetting = async (
  page: Page,
  key: string,
  value: unknown,
): Promise<void> => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const document = (await settingsRpc(page, 'accountGet', null)).result;
    if (!document) break;
    const values = Object.fromEntries(
      Object.entries(document.values).filter(([name]) => name !== key),
    );
    if (value !== undefined) values[key] = value;
    if ((await settingsRpc(page, 'accountPut', { baseRevision: document.revision, values })).ok)
      return;
  }
  throw new Error(`Could not put back the account setting ${key}`);
};
