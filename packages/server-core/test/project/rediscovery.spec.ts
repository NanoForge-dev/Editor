import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { Logger } from '@nanoforge-dev/editor-kernel';

import { type ConfigLoader, staticConfigLoader } from '../../src/project/config-loader';
import { discoverProject } from '../../src/project/discovery';
import { OpenProject } from '../../src/project/project-registry';

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as Logger;

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(import.meta.dirname, '../.tmp-rediscovery-'));
  cpSync(join(import.meta.dirname, '../fixtures/pong-network'), root, { recursive: true });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

it('keeps the newest reading when an older one ends last', async () => {
  const held = Promise.withResolvers<undefined>();
  const started = Promise.withResolvers<undefined>();
  let hold = false;
  const loader: ConfigLoader = {
    load: async (file) => {
      /** The apps are read in turn: the first one's libraries are read before this one waits. */
      const wait = hold && file.includes('apps/server');
      const config = await staticConfigLoader.load(file);
      if (wait) {
        started.resolve(undefined);
        await held.promise;
      }
      return config;
    },
  };
  const model = await discoverProject({ id: 'p', root, location: 'pong', loader });
  const ref = { path: 'pong' };
  const project = new OpenProject('p', root, ref, 'pong', true, model, loader, logger);

  hold = true;
  const older = project.rediscover();
  await started.promise;
  hold = false;
  const library = join(root, 'node_modules/@nanoforge-dev/common');
  mkdirSync(library, { recursive: true });
  writeFileSync(join(library, 'package.json'), '{"version":"1.0.0"}');
  await project.rediscover();
  const newest = project.model.get();
  expect(newest.apps.some((app) => app.availableEngineLibs.length)).toBe(true);
  held.resolve(undefined);
  await older;
  expect(project.model.get()).toBe(newest);
  project.dispose();
});
