import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { expandFolders, openProject, resetLayout, saved } from './helpers';
import { type Page, expect, test } from './test';
import { PONG } from './workspace';

const SOUND = join(PONG, 'apps/client/assets/beep.wav');

/** A valid 8 kHz mono WAV of silence, long enough to still play while the test checks it. */
const silentWav = (seconds: number) => {
  const samples = 8000 * seconds;
  const wav = Buffer.alloc(44 + samples, 0x80);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples, 40);
  return wav;
};

const grid = (page: Page) => page.getByRole('listbox', { name: 'Files in apps/client/assets' });

test.beforeEach(async ({ page }) => {
  writeFileSync(SOUND, silentWav(10));
  await openProject(page, 'pong');
  await page.waitForURL(/\/project\//);
  await resetLayout(page);
});

test.afterEach(async ({ page }) => {
  rmSync(SOUND, { force: true });
  await resetLayout(page);
  await saved(page);
});

test('tabbing into the file grid shows a focus outline', async ({ page }) => {
  await expandFolders(page, 'apps', 'client', 'assets');
  const files = grid(page);
  await expect(files.getByRole('option', { name: /beep\.wav/ })).toBeVisible();
  await expect(async () => {
    await page.keyboard.press('Tab');
    await expect(files).toBeFocused({ timeout: 100 });
  }).toPass({ timeout: 10_000 });
  const outline = await files.evaluate((element) => {
    const style = getComputedStyle(element);
    return { style: style.outlineStyle, width: parseFloat(style.outlineWidth) };
  });
  expect(outline.style).not.toBe('none');
  expect(outline.width).toBeGreaterThan(0);
});

test('a sound tile plays from the keyboard, its play button is no tab stop', async ({ page }) => {
  await expandFolders(page, 'apps', 'client', 'assets');
  const files = grid(page);
  const tile = files.getByRole('option', { name: /beep\.wav/ });
  await expect(tile).toHaveAttribute('aria-keyshortcuts', 'P');
  await expect(tile.getByRole('button', { name: 'Play beep.wav' })).toHaveAttribute(
    'tabindex',
    '-1',
  );
  await tile.click();
  await expect(tile).toBeFocused();
  await page.keyboard.press('p');
  await expect(tile.getByRole('button', { name: 'Stop beep.wav' })).toBeVisible();
  /** Holding P (a repeated keydown) or Shift+P doesn't toggle it again. */
  await tile.dispatchEvent('keydown', { key: 'p', repeat: true, bubbles: true });
  await expect(tile.getByRole('button', { name: 'Stop beep.wav' })).toBeVisible();
  await page.keyboard.press('Shift+P');
  await expect(tile.getByRole('button', { name: 'Stop beep.wav' })).toBeVisible();
  await page.keyboard.press('p');
  await expect(tile.getByRole('button', { name: 'Play beep.wav' })).toBeVisible();
});

test('the scene zoom readout is a status that says what it measures', async ({ page }) => {
  await page.getByRole('tab', { name: 'Scene', exact: true }).click();
  await expect(page.getByRole('application', { name: '2D scene' })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Zoom' })).toHaveText(/^Zoom \d+%$/);
});
