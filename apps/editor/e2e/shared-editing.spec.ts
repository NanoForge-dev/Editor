import type { WebSocketRoute } from '@playwright/test';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { openProject, showPanel } from './helpers';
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
/**
 * Text of the editor's visible lines (Monaco renders spaces as no-break spaces). Not `innerText`:
 * it breaks a line where another session's caret stands.
 */
const editorText = async (page: Page) =>
  (await lines(page).locator('.view-line').allTextContents()).join('\n').replace(/\u00a0/g, ' ');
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

test('text typed while the server is away survives a reload, and saving says it waits', async ({
  page,
}) => {
  test.setTimeout(60_000);
  let away = false;
  const sockets = new Set<WebSocketRoute>();
  await page.routeWebSocket(/\/rpc\/ws/, (socket) => {
    if (away) return void socket.close();
    socket.connectToServer();
    sockets.add(socket);
  });
  await openShared(page);
  await lines(page).click();
  await page.keyboard.press('Control+Home');

  away = true;
  for (const socket of sockets) await socket.close();
  await page.keyboard.type('// typed away\n');
  await page.keyboard.press('Control+s');
  await expect(
    page.getByRole('alert').filter({ hasText: 'Your text is kept in this browser' }),
  ).toBeVisible();
  /** The browser store is written once the typing pauses. */
  await page.waitForTimeout(1000);

  away = false;
  await openShared(page);
  await expect.poll(() => editorText(page)).toContain('// typed away');
  await expect(dirty(page)).toBeVisible();
  await lines(page).click();
  await page.keyboard.press('Control+s');
  await expect(dirty(page)).toBeHidden();
  expect(readFileSync(FILE, 'utf8')).toContain('// typed away');
});

test('a file renamed by one session stays open in the other, unsaved text included', async ({
  page,
  browser,
}) => {
  test.setTimeout(60_000);
  const context = await browser.newContext({ viewport: { width: 1440, height: 860 } });
  const other = await context.newPage();
  const rename = (from: string, to: string) =>
    page.evaluate(
      async ([from, to]) => {
        const project = decodeURIComponent(location.pathname.split('/').at(-1)!);
        const response = await fetch('/rpc/fs.rename', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ project, from, to, overwrite: false }),
        });
        if (!response.ok) throw new Error(await response.text());
      },
      [from, to],
    );
  const folder = 'apps/client/src/scratch';
  let renamed = false;
  try {
    await openShared(page);
    await openShared(other);
    await lines(other).click();
    await other.keyboard.press('Control+Home');
    await other.keyboard.type('// not saved\n');
    await expect.poll(() => editorText(page)).toContain('// not saved');

    await rename(`${folder}/shared.ts`, `${folder}/renamed.ts`);
    renamed = true;
    const tab = other.getByRole('tab', { name: /renamed\.ts/ });
    await expect(tab).toBeVisible();
    await expect(other.getByRole('tab', { name: /shared\.ts/ })).toHaveCount(0);
    await expect.poll(() => editorText(other)).toContain('// not saved');
    /** Past the changes on disk, which come in two batches: the tab stays, without a banner. */
    await other.waitForTimeout(1000);
    await expect(tab).toBeVisible();
    await expect(other.getByRole('button', { name: 'Keep mine' })).toHaveCount(0);
    await lines(other).click();
    await other.keyboard.press('Control+s');
    await expect(tab.getByLabel('Unsaved changes')).toBeHidden();
  } finally {
    if (renamed) await rename(`${folder}/renamed.ts`, `${folder}/shared.ts`);
    await context.close();
  }
});

test('an operation shows in the history of the other session, and undoes around its edits', async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  const context = await browser.newContext({ viewport: { width: 1440, height: 860 } });
  const other = await context.newPage();
  const history = (each: Page) => each.getByRole('region', { name: 'History of shared.ts' });
  const before = readFileSync(FILE, 'utf8');
  const step = (each: Page) => history(each).getByRole('button', { name: /^Format with Prettier/ });
  try {
    await openShared(page);
    await openShared(other);
    for (const each of [page, other]) {
      await showPanel(each, 'History');
      await lines(each).click();
    }
    await page.keyboard.press('Control+End');
    await page.keyboard.type('export const   spaced   =   2');
    await page.keyboard.press('Shift+Alt+F');
    await expect(step(page)).toBeVisible({ timeout: 20_000 });
    await expect(step(page)).not.toContainText('another tab');

    await expect(step(other)).toContainText('You, in another tab');
    await expect(step(other)).toHaveClass(/foreign/);
    await expect.poll(() => editorText(other)).toContain('export const spaced = 2;');

    /** The other session types elsewhere in the file: Ctrl+Z there leaves the operation. */
    await other.keyboard.press('Control+Home');
    await other.keyboard.type('// theirs\n');
    await expect.poll(() => editorText(page)).toContain('// theirs');
    await other.keyboard.type('gone');
    await other.keyboard.press('Control+z');
    await expect.poll(() => editorText(other)).not.toContain('gone');
    /** As in any file, the line break before the word is of the same undo step. */
    expect(await editorText(other)).toContain('// theirs');
    expect(await editorText(other)).toContain('export const spaced = 2;');

    await page.keyboard.press('Control+End');
    await page.keyboard.type('mine');
    await page.keyboard.press('Control+z');
    await expect.poll(() => editorText(page)).not.toContain('mine');
    expect(await editorText(page)).toContain('// theirs');
    expect(await editorText(page)).toContain('export const spaced = 2;');

    /** The operation is undone from the history, around what the other typed. */
    await history(page).getByRole('button').and(page.locator('.initial')).click();
    for (const each of [page, other])
      await expect.poll(() => editorText(each)).toContain('export const   spaced   =   2');
    expect(await editorText(page)).toContain('// theirs');
    await expect(step(page)).toBeVisible();

    await lines(page).click();
    await page.keyboard.press('Control+s');
    await expect(dirty(page)).toBeHidden();
  } finally {
    await context.close();
    writeFileSync(FILE, before);
  }
});

test('undoing a file creation is refused while another session has the file open', async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  const context = await browser.newContext({ viewport: { width: 1440, height: 860 } });
  const other = await context.newPage();
  const copy = join(GAME, 'apps/client/src/scratch/shared copy.ts');
  const row = (each: Page, name: RegExp) => each.getByRole('treeitem', { name });
  try {
    await openShared(page);
    await row(page, /^shared\.ts( |$)/).click();
    await page.keyboard.press('Control+d');
    await expect.poll(() => existsSync(copy)).toBe(true);
    await openShared(other);
    await row(other, /^shared copy\.ts( |$)/).dblclick();
    await expect(other.getByRole('tab', { name: /shared copy\.ts/ })).toBeVisible();
    await expect.poll(() => editorText(other)).toContain('NanoforgeFactory');

    await row(page, /^shared copy\.ts( |$)/).click();
    await page.keyboard.press('Control+z');
    const refused = page.getByRole('alert').filter({ hasText: 'Could not undo: Copy shared.ts' });
    await expect(refused).toContainText('shared copy.ts is open for ');
    expect(existsSync(copy)).toBe(true);

    /** Gone from the other session, the file goes with the undo. */
    await context.close();
    await expect
      .poll(async () => {
        await row(page, /^shared copy\.ts( |$)/)
          .click({ timeout: 1000 })
          .catch(() => undefined);
        await page.keyboard.press('Control+z');
        return existsSync(copy);
      })
      .toBe(false);
  } finally {
    await context.close();
    rmSync(copy, { force: true });
  }
});
