import type { TestInfo } from '@playwright/test';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { openProject } from './helpers';
import { expect, test } from './test';
import { PONG, WORKSPACE } from './workspace';

/**
 * A copy of pong never trusted before, named after the test, its repeat and its retry: the server
 * remembers a trusted folder until the run ends.
 */
const copyPong = (prefix: string, { repeatEachIndex, retry }: TestInfo) => {
  const name = `${prefix}-${repeatEachIndex}-${retry}`;
  const folder = join(WORKSPACE, name);
  rmSync(folder, { recursive: true, force: true });
  cpSync(PONG, folder, {
    recursive: true,
    filter: (source) => !source.includes(`${PONG}/.nanoforge`),
  });
  return { name, folder };
};

/** Removes the copies the tests made. */
const copies: string[] = [];
test.afterAll(() => {
  for (const folder of copies) rmSync(folder, { recursive: true, force: true });
});

test('opens a folder in restricted mode until it is trusted', async ({ page }, testInfo) => {
  /** With a plugin of its own. */
  const { name, folder } = copyPong('restricted', testInfo);
  copies.push(folder);
  const plugin = join(folder, '.nanoforge/plugins/@acme/restricted');
  mkdirSync(plugin, { recursive: true });
  writeFileSync(
    join(plugin, 'nanoforge.manifest.json'),
    JSON.stringify({
      type: 'plugin',
      name: '@acme/restricted',
      version: '1.0.0',
      engines: { editor: '*' },
      entry: { client: 'index.js' },
    }),
  );
  writeFileSync(join(plugin, 'index.js'), 'export const activate = () => {};\n');

  await page.goto(`/load?path=${name}`);
  await page.getByRole('button', { name: 'Open in restricted mode', exact: true }).click();
  await page.waitForURL(/\/project\//);
  const restricted = page.getByText(/^Restricted mode: .* code does not run$/);
  await expect(restricted).toBeVisible();

  await page
    .getByRole('toolbar', { name: 'Run' })
    .getByRole('button', { name: 'Play', exact: false })
    .click();
  await expect(page.getByText('Trust this folder to play its games')).toBeVisible();

  const settings = async () => {
    await page.locator('[data-nf-part="screen"]').click();
    await page.keyboard.press('Control+Alt+s');
    const dialog = page.getByRole('dialog', { name: 'Settings' });
    await dialog.getByRole('treeitem', { name: 'Plugins' }).click();
    return dialog.getByRole('region', { name: 'Plugins' });
  };
  await expect(
    (await settings()).getByText('@acme/restricted · 1.0.0 · installed for this project', {
      exact: false,
    }),
  ).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Trust this folder' }).first().click();
  await page.waitForURL(/\/project\//);
  await expect(page.getByRole('tab', { name: 'Files' })).toBeVisible();
  await expect(restricted).toHaveCount(0);
  await expect(
    (await settings()).getByText('@acme/restricted · 1.0.0 · installed for this project', {
      exact: false,
    }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
});

test('the first Trust and open of a folder logs no error', async ({ page }, testInfo) => {
  const { name, folder } = copyPong('first-trust', testInfo);
  copies.push(folder);
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  /** The last requests of the project opening: the plugins' suggestions and the git state. */
  const settled = (method: string) =>
    page.waitForResponse((response) => response.url().endsWith(`/rpc/${method}`));
  const opened = Promise.all([settled('plugins.suggestions'), settled('git.status')]);
  await openProject(page, name);
  await page.waitForURL(/\/project\//);
  await expect(page.getByRole('tab', { name: 'Files' })).toBeVisible();
  await opened;
  await expect(page.getByText('Could not read the repository')).toHaveCount(0);
  expect(errors).toEqual([]);
});
