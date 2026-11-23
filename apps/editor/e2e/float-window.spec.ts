import { openProject, panelTab, resetLayout, saved } from './helpers';
import { expect, test } from './test';

test('moves and resizes a floating window with the keyboard, keeping it on screen', async ({
  page,
}) => {
  await openProject(page, 'pong');
  await page.waitForURL(/\/project\//);
  await expect(page.getByRole('tab', { name: 'Files' })).toBeVisible();
  await resetLayout(page);

  await panelTab(page, 'Console').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Float' }).click();
  const float = page.getByRole('dialog', { name: 'Console (floating)' });
  await expect(float).toBeVisible();
  const box = async () => (await float.boundingBox())!;
  const viewport = page.viewportSize()!;
  const press = async (key: string, times = 1) => {
    for (let i = 0; i < times; i++) await page.keyboard.press(key);
  };

  const resize = float.getByRole('button', { name: 'Resize window' });
  await expect(resize).toHaveAccessibleDescription(/arrow keys/i);
  await resize.focus();
  const start = await box();
  await press('Shift+ArrowRight');
  await press('ArrowDown');
  await expect
    .poll(async () => {
      const now = await box();
      return [Math.round(now.width - start.width), Math.round(now.height - start.height)];
    })
    .toEqual([40, 10]);
  /** Growing stops at the edge of the screen, shrinking at the smallest window size. */
  await press('Shift+ArrowRight', 60);
  await expect.poll(async () => Math.round((await box()).width)).toBeGreaterThan(start.width + 40);
  const grown = await box();
  expect(grown.x + grown.width).toBeLessThanOrEqual(viewport.width + 1);
  await press('Shift+ArrowDown', 60);
  await expect.poll(async () => Math.round((await box()).height)).toBeGreaterThan(start.height);
  const tall = await box();
  expect(tall.y + tall.height).toBeLessThanOrEqual(viewport.height + 1);
  await press('Shift+ArrowLeft', 60);
  await press('Shift+ArrowUp', 60);
  await expect
    .poll(async () => {
      const now = await box();
      return [Math.round(now.width), Math.round(now.height)];
    })
    .toEqual([200, 120]);
  /** Past the history's merge window: the moves below are an undo step of their own. */
  await saved(page);

  const move = float.getByRole('button', { name: 'Move window' });
  await expect(move).toHaveAccessibleDescription(/arrow keys/i);
  await move.focus();
  const placed = await box();
  await press('ArrowRight');
  await press('Shift+ArrowDown');
  await expect
    .poll(async () => {
      const now = await box();
      return [Math.round(now.x - placed.x), Math.round(now.y - placed.y)];
    })
    .toEqual([10, 40]);
  /** Moved into the top left corner, the window keeps a part on screen, as with a drag. */
  await press('Shift+ArrowLeft', 60);
  await press('Shift+ArrowUp', 60);
  await expect
    .poll(async () => {
      const before = await box();
      await press('ArrowLeft');
      await press('ArrowUp');
      const after = await box();
      return [Math.round(after.x - before.x), Math.round(after.y - before.y)];
    })
    .toEqual([0, 0]);
  const cornered = await box();
  expect(cornered.y).toBeGreaterThanOrEqual(0);
  expect(cornered.x + cornered.width).toBeGreaterThanOrEqual(79);
  /** Presses past the edge don't build up: one press back moves it at once. */
  await press('ArrowRight');
  await expect.poll(async () => Math.round((await box()).x - cornered.x)).toBe(10);

  await page.locator('[data-nf-part="screen"]').click();
  await page.keyboard.press('Control+z');
  await expect
    .poll(async () => {
      const now = await box();
      return [now.x, now.y, now.width, now.height].map(Math.round);
    })
    .toEqual([placed.x, placed.y, placed.width, placed.height].map(Math.round));

  await resetLayout(page);
  await saved(page);
});

test('brings a floating window to the front when the keyboard focus moves into it', async ({
  page,
}) => {
  await openProject(page, 'pong');
  await page.waitForURL(/\/project\//);
  await expect(page.getByRole('tab', { name: 'Files' })).toBeVisible();
  await resetLayout(page);

  for (const name of ['Console', 'Files']) {
    await panelTab(page, name).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Float' }).click();
    await expect(page.getByRole('dialog', { name: `${name} (floating)` })).toBeVisible();
  }
  const z = (name: string) =>
    page
      .getByRole('dialog', { name: `${name} (floating)` })
      .evaluate((element) => Number(getComputedStyle(element).zIndex));
  expect(await z('Files')).toBeGreaterThan(await z('Console'));

  /** Shift+Tab from the front window until the focus lands in the one behind it (earlier in the page). */
  const console = page.getByRole('dialog', { name: 'Console (floating)' });
  await page
    .getByRole('dialog', { name: 'Files (floating)' })
    .getByRole('button', { name: 'Move window' })
    .focus();
  for (let i = 0; i < 50; i++) {
    if (await console.evaluate((element) => element.contains(document.activeElement))) break;
    await page.keyboard.press('Shift+Tab');
  }
  await expect(console.locator(':focus')).toHaveCount(1);
  await expect.poll(async () => (await z('Console')) > (await z('Files'))).toBe(true);

  await resetLayout(page);
  await saved(page);
});
