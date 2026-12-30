import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';

import { openProject, resetLayout, saved, showPanel } from './helpers';
import { type Page, expect, test } from './test';
import { PONG } from './workspace';

/**
 * Sharing a project on the LAN (ADR 0008) on the built server: its second listener, the host and a
 * guest who joins with a name. What guests may not do is in the unit tests of `server-core`
 * (`test/share`).
 */
const lan = Object.values(networkInterfaces())
  .flat()
  .some((address) => address?.family === 'IPv4' && !address.internal);

const people = (of: Page) => of.getByRole('list', { name: 'People on this project' });

test.skip(!lan, 'This machine has no LAN address to share on');

const FILE = join(PONG, 'scratch/lan.ts');
const LOCAL_SETTINGS = join(PONG, '.nanoforge/editor/local.json');

/** Shares pong from the menu: the link for the guests. */
const share = async (page: Page): Promise<string> => {
  await openProject(page, 'pong');
  await page.waitForURL(/\/project\//);
  await resetLayout(page);
  await page.getByRole('menuitem', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Share this project on the LAN…' }).click();
  await expect(page.getByText('The link travels in clear on the LAN')).toBeVisible();
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  const shared = page.getByText(/^Shared on the LAN: /);
  await expect(shared).toBeVisible();
  const link = /(http:\/\/\S+)/.exec((await shared.textContent()) ?? '')?.[1];
  expect(link).toMatch(/\/project\/[^?]+\?token=/);
  return link!;
};

const stopSharing = async (page: Page) => {
  await page.keyboard.press('Escape');
  await page.getByRole('menuitem', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Stop sharing' }).click();
  await expect(page.getByText('The editor is not shared anymore')).toBeVisible();
};

test.afterEach(async ({ page }) => {
  await page.request.post('/rpc/share.stop', {
    headers: { 'content-type': 'application/json' },
    data: 'null',
  });
});

test('a guest joins a shared project with a name', async ({ page, browser }) => {
  const link = await share(page);
  /** The link is one long word: it must not push the toast's button off the window. */
  await expect(
    page
      .getByRole('status')
      .filter({ hasText: 'Shared on the LAN' })
      .getByRole('button', { name: 'Dismiss' }),
  ).toBeInViewport({ ratio: 1 });

  const context = await browser.newContext();
  try {
    const guest = await context.newPage();
    await guest.goto(link);
    await expect(guest.getByRole('heading', { name: 'Join the shared project' })).toBeVisible();
    await guest.getByRole('button', { name: 'Join' }).click();
    await expect(guest.getByRole('alert')).toHaveText('Enter a name');
    await guest.getByLabel('Your name').fill('Ada');
    await guest.getByRole('button', { name: 'Join' }).click();
    await expect(guest.getByText('Guest · Ada')).toBeVisible();

    /** Presence (#233): each sees the other by name, and the host hears of the join. */
    await expect(people(page).getByRole('listitem')).toHaveCount(2);
    await expect(people(page)).toContainText('Ada');
    await expect(people(guest).getByRole('listitem')).toHaveCount(2);
    /** "Is on" when Ada comes within 3 s of the host opening the project, else "joined". */
    await expect(page.getByText(/^Ada (is on this|joined the) project\.$/)).toBeAttached({
      timeout: 10_000,
    });

    await guest.getByRole('menuitem', { name: 'File', exact: true }).click();
    await expect(guest.getByRole('menuitem', { name: 'Stop sharing' })).toHaveCount(0);
  } finally {
    await context.close();
  }
  await expect(people(page)).toBeHidden();

  await stopSharing(page);
  expect((await fetch(link).catch(() => undefined))?.ok).not.toBe(true);
});

/** A guest's page is plain http on a LAN address: the browser gives it no `crypto.subtle`. */
test('a guest edits, saves, sees the components, and is told when the share stops', async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  writeFileSync(FILE, 'export const value = 1;\n');
  const context = await browser.newContext({ viewport: { width: 1440, height: 860 } });
  const errors: string[] = [];
  try {
    const link = await share(page);
    await saved(page);
    const hostSettings = readFileSync(LOCAL_SETTINGS, 'utf8');
    const guest = await context.newPage();
    guest.on('pageerror', (error) => errors.push(error.message));
    await guest.goto(link);
    await guest.getByLabel('Your name').fill('Ada');
    await guest.getByRole('button', { name: 'Join' }).click();
    await expect(guest.getByText('Guest · Ada')).toBeVisible();
    expect(await guest.evaluate(() => isSecureContext)).toBe(false);

    await showPanel(guest, 'Components');
    await expect(
      guest.getByRole('region', { name: 'Components', exact: true }).getByText('Velocity'),
    ).toBeVisible({ timeout: 30_000 });

    /** The guest's layout is its own: the project's `local.json` is the host's. */
    await saved(guest);
    expect(readFileSync(LOCAL_SETTINGS, 'utf8')).toBe(hostSettings);
    await guest.locator('[data-nf-part="screen"]').click();
    await guest.keyboard.press('Control+Alt+s');
    await guest.getByRole('button', { name: 'Edit as JSON' }).click();
    await expect(guest.getByRole('menuitem', { name: /settings\.json/ })).toBeVisible();
    await expect(guest.getByRole('menuitem', { name: /local\.json/ })).toHaveCount(0);
    await guest.keyboard.press('Escape');
    await guest.keyboard.press('Escape');
    await expect(guest.getByRole('dialog', { name: 'Settings' })).toHaveCount(0);

    await showPanel(guest, 'Files');
    /** Searched for: the tree renders the rows in view only, and earlier tests expand folders. */
    await guest.getByRole('textbox', { name: 'Search files' }).fill('lan.ts');
    await guest.getByRole('treeitem', { name: /^lan\.ts( |$)/ }).dblclick();
    const lines = guest.locator('.monaco-editor .view-lines').first();
    await expect(lines).toContainText('value', { timeout: 30_000 });
    await lines.click();
    await guest.keyboard.press('Control+End');
    await guest.keyboard.type('export const guest = 2;');
    const unsaved = guest.getByRole('tab', { name: /lan\.ts/ }).getByLabel('Unsaved changes');
    await expect(unsaved).toBeVisible();
    await guest.keyboard.press('Control+s');
    await expect(unsaved).toBeHidden();
    expect(readFileSync(FILE, 'utf8')).toContain('export const guest = 2;');

    await stopSharing(page);
    await expect(
      guest.getByRole('alert').filter({ hasText: 'Disconnected from the shared editor' }),
    ).toBeVisible({ timeout: 10_000 });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    rmSync(FILE, { force: true });
  }
});
