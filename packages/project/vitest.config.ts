import { playwright } from '@vitest/browser-playwright';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

import { coverage } from '../../vitest.coverage.ts';

const root = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));

/**
 * Node tests (`*.spec.ts`) and real browser tests of the caches (`*.browser.spec.ts`: OPFS,
 * IndexedDB, Web Locks) on Chromium and Firefox. WebKit needs system libraries some Linux
 * distributions lack: `BROWSERS=chromium,firefox,webkit` adds it where it runs. Set CHROME to
 * use a locally installed Chromium instead of Playwright's.
 */
export default defineConfig({
  test: {
    passWithNoTests: true,
    testTimeout: 20_000,
    coverage: coverage(),
    setupFiles: [root('vitest.setup.ts')],
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          include: ['test/**/*.spec.ts'],
          exclude: ['**/*.browser.spec.ts'],
          globalSetup: [root('vitest.global-setup.ts')],
        },
      },
      {
        extends: true,
        test: {
          name: 'browser',
          include: ['test/**/*.browser.spec.ts'],
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: (process.env.BROWSERS ?? 'chromium,firefox')
              .split(',')
              .map((browser) => browser.trim() as 'chromium' | 'firefox' | 'webkit')
              .map((browser) => ({
                browser,
                ...(browser === 'chromium' &&
                  process.env.CHROME && {
                    provider: playwright({
                      launchOptions: {
                        executablePath: process.env.CHROME,
                        /** Without a usable GPU (the nightly image), Chromium's GPU process crashes and the page can hang. */
                        args: ['--disable-gpu'],
                      },
                    }),
                  }),
              })),
          },
        },
      },
    ],
  },
});
