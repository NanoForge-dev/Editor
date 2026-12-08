import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadEnv } from '../../src/env/load-env';
import { CliService } from '../../src/process/cli-service';
import { newProject } from '../../src/project/new-project';
import { writeFakeNf } from '../mocks/setup-tools';

let tools: string;

beforeEach(() => {
  tools = mkdtempSync(join(tmpdir(), 'nf-new-'));
});
afterEach(() => rmSync(tools, { recursive: true, force: true }));

describe('newProject', () => {
  it('stops an nf new that takes too long', async () => {
    writeFileSync(join(tools, 'nf-slow'), '');
    const cli = new CliService(
      loadEnv({ NODE_ENV: 'test', FS_ROOT: tools, NF_CLI_PATH: writeFakeNf(tools) }, tools),
    );
    const options = {
      name: 'slow',
      path: 'slow',
      language: 'ts',
      server: false,
      install: false,
      packageManager: 'npm',
      strict: true,
    } as const;
    const started = Date.now();
    await expect(newProject(cli, tools, options, AbortSignal.timeout(200))).rejects.toMatchObject({
      code: 'TIMEOUT',
    });
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
