import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { gatewayProjectRoot } from '../../src/project/project-registry';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const clone = () => {
  const root = mkdtempSync(join(tmpdir(), 'nf-gateway-'));
  roots.push(root);
  mkdirSync(join(root, '.git/hooks'), { recursive: true });
  mkdirSync(join(root, 'game'));
  symlinkSync('.git', join(root, 'sub'));
  return root;
};

describe('gatewayProjectRoot', () => {
  it('takes the clone, or the folder its dir names inside it', async () => {
    const root = clone();
    expect(await gatewayProjectRoot(root, null)).toBe(root);
    expect(await gatewayProjectRoot(root, 'game')).toBe(join(root, 'game'));
  });

  it('never roots a project in the clone .git folder, nor outside the clone', async () => {
    const root = clone();
    for (const dir of ['.git', '.git/hooks', '.GIT', 'game/../.git', 'sub', '..', '/etc'])
      await expect(gatewayProjectRoot(root, dir), dir).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
  });
});
