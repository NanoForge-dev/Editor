import { describe, expect, it } from 'vitest';

import { Container, CoreServices, ExtensionRegistry } from '@nanoforge-dev/editor-kernel';
import { PROJECT_CHECKS } from '@nanoforge-dev/editor-project';

import { registerCoreChecks } from '../../src/lib/adoption/core-checks';

const LIBS = ['@nanoforge-dev/core', '@nanoforge-dev/ecs-client'];

/** The titles of the install check, for a project of one app. */
const installCheck = async (options: {
  folder: boolean;
  missing: string[];
  available: string[];
}): Promise<string[]> => {
  const services = new Container('test');
  const extensions = new ExtensionRegistry();
  services.provide(CoreServices.Extensions, extensions);
  registerCoreChecks(services, { mode: 'OFFLINE' } as never, {} as never);
  const app = {
    id: 'client',
    name: 'client',
    type: 'client',
    root: 'apps/client',
    missingEngineLibs: options.missing,
    availableEngineLibs: options.available,
  };
  const project = {
    model: { get: () => ({ apps: [app] }) },
    fs: {
      entry: (path: string) => (options.folder && path === 'node_modules' ? { path } : undefined),
    },
  };
  const check = extensions.getValues(PROJECT_CHECKS).find(({ id }) => id === 'core.install')!;
  return (await check.run(project as never)).map(({ title }) => title);
};

describe('the install check', () => {
  it('asks to install the dependencies of a project without node_modules', async () => {
    expect(await installCheck({ folder: false, missing: LIBS, available: [] })).toEqual([
      'Install the dependencies',
    ]);
  });

  it('still asks when node_modules only holds a cache (the CLI makes node_modules/.unrun)', async () => {
    expect(await installCheck({ folder: true, missing: LIBS, available: [] })).toEqual([
      'Install the dependencies',
    ]);
  });

  it('stops asking after an install, though the files tree never hears of node_modules', async () => {
    expect(await installCheck({ folder: false, missing: [], available: LIBS })).toEqual([]);
  });

  it('names the libraries an installed project lacks, and says nothing when it lacks none', async () => {
    expect(
      await installCheck({ folder: true, missing: LIBS.slice(1), available: LIBS.slice(0, 1) }),
    ).toEqual(['Install @nanoforge-dev/ecs-client']);
    expect(await installCheck({ folder: true, missing: [], available: LIBS })).toEqual([]);
  });
});
