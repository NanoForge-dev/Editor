import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { openProject } from './helpers';
import { type Page, expect, test } from './test';
import { GAME } from './workspace';

/**
 * Two sessions (two browser contexts, two cookies) on one file of a local editor: the open
 * documents are bound to the file's shared doc (ADR 0008). The relay itself is tested in
 * `collaboration.spec.ts` and the unit tests of `server-core`.
 */
const FILE = join(GAME, 'apps/client/src/scratch/shared.ts');
const FIRST_LINE = 'import { NanoforgeFactory } from "@nanoforge-dev/core";';

test.skip(!existsSync(join(GAME, 'package.json')), 'needs a built engine (NANOFORGE_ENGINE)');

const lines = (page: Page) => page.locator('.monaco-editor .view-lines').first();
/** Visible text of the editor (Monaco renders spaces as no-break spaces). */
const editorText = (page: Page) =>
  lines(page)
    .innerText()
    .then((text) => text.replace(/\u00a0/g, ' '));
/** Its lines, sorted: Monaco's line elements are not in the order they show. */
const sortedLines = async (page: Page) => (await editorText(page)).split('\n').sort().join('\n');
const dirty = (page: Page) =>
  page.getByRole('tab', { name: /shared\.ts/ }).getByLabel('Unsaved changes');

const openShared = async (page: Page) => {
  await openProject(page, 'game');
  await page.waitForURL(/\/project\//);
  for (const folder of ['apps', 'client', 'src', 'scratch']) {
    await page.getByRole('treeitem', { name: new RegExp(`^${folder}( |$)`) }).click();
    await page.keyboard.press('ArrowRight');
  }
  await page.getByRole('treeitem', { name: /^shared\.ts( |$)/ }).dblclick();
  await expect.poll(() => editorText(page), { timeout: 30_000 }).toContain('NanoforgeFactory');
};

test('two sessions type in one file, see each other and save once for both', async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  const context = await browser.newContext({ viewport: { width: 1440, height: 860 } });
  const other = await context.newPage();
  const errors: string[] = [];
  other.on('pageerror', (error) => errors.push(error.message));
  try {
    await openShared(page);
    await openShared(other);

    /** The other session's caret at the end of the first line. */
    await lines(other).click();
    await other.keyboard.press('Control+Home');
    await other.keyboard.press('End');

    await lines(page).click();
    await page.keyboard.press('Control+Home');
    await page.keyboard.type('/* a */ ');
    await expect.poll(() => editorText(other)).toContain(`/* a */ ${FIRST_LINE}`);

    /** The remote insert moved the text, not the caret: it still types at the line's end. */
    await other.keyboard.type(' /* b */');
    await expect.poll(() => editorText(page)).toContain(`/* a */ ${FIRST_LINE} /* b */`);
    await expect(dirty(page)).toBeVisible();
    await expect(dirty(other)).toBeVisible();

    /**
     * Typed at the same time, at two places: both copies hold the same lines, and the same text,
     * since saving clears the mark only where the text is the saved one (sha1 of `saved`).
     */
    await page.keyboard.press('Control+End');
    await other.keyboard.press('Control+Home');
    await Promise.all([
      page.keyboard.type('// from the first\n'),
      other.keyboard.type('// from the other\n'),
    ]);
    await expect
      .poll(async () => (await sortedLines(page)) === (await sortedLines(other)))
      .toBe(true);
    const text = await editorText(page);
    expect(text).toContain('// from the first');
    expect(text).toContain('// from the other');

    /** One save writes everyone's text and clears the mark in both. */
    await other.keyboard.press('Control+s');
    await expect(dirty(other)).toBeHidden();
    await expect(dirty(page)).toBeHidden();
    const disk = readFileSync(FILE, 'utf8');
    expect(disk).toContain(`/* a */ ${FIRST_LINE} /* b */`);
    expect(disk).toContain('// from the first');
    expect(disk).toContain('// from the other');
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
