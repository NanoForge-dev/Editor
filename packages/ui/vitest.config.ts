import { svelte } from '@sveltejs/vite-plugin-svelte';
import { playwright } from '@vitest/browser-playwright';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

import { coverage } from '../../vitest.coverage.ts';

/**
 * Node tests (`*.spec.ts`) and real browser tests (`*.svelte.spec.ts`, Chromium through
 * Playwright). Set CHROME to use a locally installed browser instead of Playwright's.
 */
export default defineConfig({
  plugins: [svelte({ compilerOptions: { runes: true } })],
  test: {
    passWithNoTests: true,
    testTimeout: 20_000,
    coverage: coverage({ svelte: true }),
    setupFiles: [fileURLToPath(new URL('../../vitest.setup.ts', import.meta.url))],
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          include: ['test/**/*.spec.ts'],
          exclude: ['**/*.svelte.spec.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'browser',
          include: ['test/**/*.svelte.spec.ts'],
          browser: {
            enabled: true,
            headless: true,
            provider: playwright({
              /** Without a usable GPU (the nightly image), Chromium's GPU process crashes and the page can hang. */
              launchOptions: {
                args: ['--disable-gpu'],
                ...(process.env.CHROME && { executablePath: process.env.CHROME }),
              },
            }),
            instances: [{ browser: 'chromium' }],
          },
        },
      },
    ],
  },
});
