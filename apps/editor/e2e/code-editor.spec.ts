import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { openProject } from './helpers';
import { type Page, expect, test } from './test';
import { GAME } from './workspace';

const SCRATCH = 'apps/client/src/scratch';

test.skip(!existsSync(join(GAME, 'package.json')), 'needs a built engine (NANOFORGE_ENGINE)');

const onDisk = (name: string) => readFileSync(join(GAME, SCRATCH, `${name}.ts`), 'utf8');
/** Visible text of the editor (Monaco renders spaces as no-break spaces). */
const editorText = (page: Page) =>
  page
    .locator('.monaco-editor .view-lines')
    .first()
    .innerText()
    .then((text) => text.replace(/\u00a0/g, ' '));

const openScratch = async (page: Page, name: string) => {
  await openProject(page, 'game');
  await page.waitForURL(/\/project\//);
  /** A row can end with a mark (unsaved shared changes inside): match the name's start. */
  for (const folder of ['apps', 'client', 'src', 'scratch']) {
    await page.getByRole('treeitem', { name: new RegExp(`^${folder}( |$)`) }).click();
    await page.keyboard.press('ArrowRight');
  }
  await page.getByRole('treeitem', { name: new RegExp(`^${name}\\.ts( |$)`) }).dblclick();
  await expect(page.getByRole('tab', { name: 'Script' })).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => editorText(page), { timeout: 30_000 }).toContain('NanoforgeFactory');
  await page.locator('.monaco-editor .view-lines').first().click();
};

const typeAtEnd = async (page: Page, text: string) => {
  await page.keyboard.press('Control+End');
  await page.keyboard.type(text);
};

test('edits, marks, saves and restores unsaved changes', async ({ page }) => {
  test.setTimeout(90_000);
  await openScratch(page, 'edit');
  const dirty = page.getByRole('tab', { name: /edit\.ts/ }).getByLabel('Unsaved changes');

  await typeAtEnd(page, "\nexport const broken: number = 'x';");
  await expect(dirty).toBeVisible();
  await expect(page.locator('.squiggly-error').first()).toBeVisible({ timeout: 20_000 });

  await page.keyboard.press('Control+s');
  await expect(dirty).toBeHidden();
  expect(onDisk('edit')).toContain("export const broken: number = 'x';");

  await typeAtEnd(page, '\n// kept across reloads');
  await page.waitForTimeout(1000);
  await page.reload();
  await page.getByRole('tab', { name: 'Script' }).click();
  await expect.poll(() => editorText(page), { timeout: 30_000 }).toContain('kept across reloads');
  await expect(dirty).toBeVisible();
  expect(onDisk('edit')).not.toContain('kept across reloads');
  /** The shared doc keeps unsaved text on the server, past this test: none is left. */
  await page.locator('.monaco-editor .view-lines').first().click();
  await page.keyboard.press('Control+s');
  await expect(dirty).toBeHidden();
});

test('closing a tab with a middle click pastes nothing into the next one', async ({ page }) => {
  await openScratch(page, 'focus');
  const row = (name: string) =>
    page.getByRole('treeitem', { name: new RegExp(`^${name}\\.ts( |$)`) });
  await row('close').dblclick();
  const tab = page.getByRole('tab', { name: /close\.ts/ });
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  /** On Linux a middle click pastes the last selection: here the name the rename box selects. */
  await row('focus').click();
  await page.keyboard.press('F2');
  await expect(page.getByRole('textbox', { name: 'New name' })).toBeFocused();
  await page.keyboard.press('Escape');

  await page.locator('.monaco-editor .view-lines').first().click();
  await tab.click({ button: 'middle' });
  await expect(tab).toHaveCount(0);
  await expect(
    page.locator('.monaco-editor textarea, .monaco-editor .native-edit-context').first(),
  ).toBeFocused();
  /** The paste comes after the tab closed: typed then undone, a character shows it had time to. */
  await page.keyboard.type('x');
  await page.keyboard.press('Control+z');
  await expect(page.getByLabel('Unsaved changes')).toHaveCount(0);
});

test('closes a tab with unsaved shared changes at once from the keyboard, keeping them', async ({
  page,
}) => {
  await openScratch(page, 'close');
  const tab = page.getByRole('tab', { name: /close\.ts/ });
  await typeAtEnd(page, '\nexport const unsaved = 1;');
  await expect(tab.getByLabel('Unsaved changes')).toBeVisible();
  /** One Tab stop per tablist: Delete closes the tab, so its Close button is out of the order. */
  await expect(tab.getByRole('button', { name: 'Close close.ts' })).toHaveAttribute(
    'tabindex',
    '-1',
  );

  /** The text stays with the shared doc (ADR 0008): nothing to ask, nothing lost. */
  await page.keyboard.press('Alt+w');
  await expect(tab).toBeHidden();
  await expect(page.getByRole('dialog', { name: 'Save changes to close.ts?' })).toHaveCount(0);
  expect(onDisk('close')).not.toContain('unsaved');
  await expect(
    page.getByRole('treeitem', { name: /^close\.ts/ }).getByTitle('Unsaved shared changes'),
  ).toBeVisible();

  await page.getByRole('treeitem', { name: /^close\.ts/ }).dblclick();
  await expect.poll(() => editorText(page)).toContain('export const unsaved = 1;');
  await expect(tab.getByLabel('Unsaved changes')).toBeVisible();
  await page.locator('.monaco-editor .view-lines').first().click();
  await page.keyboard.press('Control+s');
  await expect(tab.getByLabel('Unsaved changes')).toBeHidden();
  expect(onDisk('close')).toContain('export const unsaved = 1;');
});

test('goes to the definition of an engine API, read-only', async ({ page }) => {
  await openScratch(page, 'definition');
  await page.keyboard.press('Control+Home');
  for (let i = 0; i < 12; i++) await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Control+k');
  await page.keyboard.press('Control+i');
  await expect(page.locator('.monaco-hover').first()).toContainText('NanoforgeFactory', {
    timeout: 20_000,
  });
  await page.keyboard.press('Escape');
  await page.keyboard.press('F12');
  const library = page.getByRole('tab', { name: /index\.d\.ts/ });
  await expect(library).toHaveAttribute('aria-selected', 'true', { timeout: 20_000 });
  await expect.poll(() => editorText(page)).toContain('NanoforgeFactory');
  await page.keyboard.type('nope');
  await expect(library.getByLabel('Unsaved changes')).toHaveCount(0);
});

test("formats with the project's Prettier and organizes imports", async ({ page }) => {
  await openScratch(page, 'format');
  await typeAtEnd(page, '\nexport const   spaced   =   { a:1 }');
  await page.keyboard.press('Shift+Alt+F');
  await expect
    .poll(() => editorText(page), { timeout: 20_000 })
    .toContain('export const spaced = { a: 1 };');

  await page.keyboard.press('Control+Home');
  await page.keyboard.type('import { Library } from "@nanoforge-dev/common";\n');
  await page.keyboard.press('Shift+Alt+O');
  await expect.poll(() => editorText(page), { timeout: 20_000 }).not.toContain('Library');
  await expect.poll(() => editorText(page)).toContain('NanoforgeFactory');
  await page.keyboard.press('Control+s');
  await expect(
    page.getByRole('tab', { name: /format\.ts/ }).getByLabel('Unsaved changes'),
  ).toBeHidden();
});

test('splits the editor to show two files side by side', async ({ page }) => {
  await openScratch(page, 'format');
  await page.keyboard.press('Control+Backslash');
  const groups = page.getByRole('region', { name: /Editor group/ });
  await expect(groups).toHaveCount(2);
  await page
    .getByRole('region', { name: 'Editor group 2' })
    .getByRole('button', { name: 'Close format.ts' })
    .click();
  await expect(groups).toHaveCount(1);
});

test('merges a change on disk into unsaved edits, and says so', async ({ page }) => {
  await openScratch(page, 'conflict');
  const dirty = page.getByRole('tab', { name: /conflict\.ts/ }).getByLabel('Unsaved changes');
  await typeAtEnd(page, '\n// mine');
  await expect(dirty).toBeVisible();
  writeFileSync(join(GAME, SCRATCH, 'conflict.ts'), `// theirs\n${onDisk('conflict')}`);

  /** A shared file merges (ADR 0008): no conflict banner, a notification. */
  await expect(page.getByText('conflict.ts changed on disk')).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => editorText(page)).toContain('// theirs');
  expect(await editorText(page)).toContain('// mine');
  await expect(page.getByRole('alert').filter({ hasText: 'changed on disk' })).toHaveCount(0);

  await page.locator('.monaco-editor .view-lines').first().click();
  await page.keyboard.press('Control+s');
  await expect(dirty).toBeHidden();
  expect(onDisk('conflict')).toMatch(/^\/\/ theirs\n[\s\S]*\/\/ mine$/);
});

test('autosaves after a delay when the setting is on', async ({ page }) => {
  const settings = join(GAME, '.nanoforge/editor/settings.json');
  mkdirSync(join(GAME, '.nanoforge/editor'), { recursive: true });
  writeFileSync(
    settings,
    JSON.stringify({
      '@nanoforge/code-editor.autoSave.afterDelay': true,
      '@nanoforge/code-editor.autoSave.delayMs': 300,
    }),
  );
  try {
    await openScratch(page, 'autosave');
    await typeAtEnd(page, '\n// saved by itself');
    await expect.poll(() => onDisk('autosave'), { timeout: 10_000 }).toContain('saved by itself');
  } finally {
    rmSync(settings, { force: true });
  }
});

test('saves on focus loss, formatting on save', async ({ page }) => {
  const settings = join(GAME, '.nanoforge/editor/settings.json');
  mkdirSync(join(GAME, '.nanoforge/editor'), { recursive: true });
  writeFileSync(
    settings,
    JSON.stringify({
      '@nanoforge/code-editor.autoSave.onFocusLoss': true,
      '@nanoforge/code-editor.onSave.format': true,
    }),
  );
  try {
    await openScratch(page, 'focus');
    await typeAtEnd(page, '\nexport const   later   =   2');
    await page.getByRole('treeitem', { name: /^focus\.ts( |$)/ }).click();
    await expect
      .poll(() => onDisk('focus'), { timeout: 10_000 })
      .toContain('export const later = 2;');

    await page.locator('.monaco-editor .view-lines').first().click();
    await typeAtEnd(page, '\nexport const both = 3;');
    await page.evaluate(() => {
      window.dispatchEvent(new Event('blur'));
      window.dispatchEvent(new Event('blur'));
    });
    await page.keyboard.press('Control+s');
    await expect
      .poll(() => onDisk('focus'), { timeout: 10_000 })
      .toContain('export const both = 3;');
    await expect(page.getByText(/changed on disk/i)).toHaveCount(0);
  } finally {
    rmSync(settings, { force: true });
  }
});

test('keeps the focus in the editor clicked while a top menu is open', async ({ page }) => {
  await openScratch(page, 'format');
  await page.getByRole('menuitem', { name: 'File', exact: true }).click();
  await expect(page.getByRole('menu')).toBeVisible();
  await page.locator('.monaco-editor .view-lines').first().click();
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => Boolean(document.activeElement?.closest('.monaco-editor'))))
    .toBe(true);
});
