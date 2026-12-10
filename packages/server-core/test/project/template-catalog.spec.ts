import { describe, expect, it, vi } from 'vitest';

import { LoggerService } from '@nanoforge-dev/editor-kernel';

import { loadEnv } from '../../src/env/load-env';
import type { CliService } from '../../src/process/cli-service';
import { TemplateCatalog } from '../../src/project/template-catalog';

const MANIFEST = { type: 'template', templates: [{ name: 'default', path: 'templates/default' }] };

/** A catalog over `answer` (the manifest request) and a CLI whose help names `--template` or not. */
const catalog = (
  answer: () => Promise<Response>,
  options: { cli?: boolean; repo?: string; now?: () => number } = {},
) => {
  const fetch = vi.fn<(url: string | URL | Request) => Promise<Response>>(() => answer());
  const run = vi.fn(() => ({
    done: Promise.resolve({
      exitCode: 0,
      stdout: options.cli === false ? 'Usage: nf new' : 'Usage: nf new\n  -t, --template <t>',
      stderr: '',
    }),
  }));
  const logs = new LoggerService();
  const env = loadEnv(
    { NODE_ENV: 'test', ...(options.repo && { TEMPLATES_REPO: options.repo }) },
    '/tmp',
  );
  return {
    fetch,
    run,
    templates: new TemplateCatalog(
      env,
      { run } as unknown as CliService,
      logs.getLogger('templates'),
      fetch as unknown as typeof globalThis.fetch,
      options.now,
    ),
  };
};

describe('TemplateCatalog', () => {
  it('lists the templates of the manifest of TEMPLATES_REPO', async () => {
    const { fetch, templates } = catalog(async () => Response.json(MANIFEST), {
      repo: 'acme/games',
    });
    expect(await templates.list()).toEqual({ templates: [{ name: 'default' }] });
    expect(String(fetch.mock.calls[0]![0])).toBe(
      'https://raw.githubusercontent.com/acme/games/HEAD/nanoforge.manifest.json',
    );
  });

  it('offers none when the repository is unreachable or has no manifest', async () => {
    expect(
      await catalog(() => Promise.reject(new TypeError('fetch failed'))).templates.list(),
    ).toBeNull();
    expect(
      await catalog(async () => new Response('Not found', { status: 404 })).templates.list(),
    ).toBeNull();
  });

  it('offers none for a manifest that is not a template one', async () => {
    const bad = [
      { type: 'package', templates: [] },
      { type: 'template', templates: [{ name: '../x', path: 'x' }] },
      { type: 'template', templates: [{ name: 'default' }] },
    ];
    for (const manifest of bad)
      expect(await catalog(async () => Response.json(manifest)).templates.list()).toBeNull();
    expect(await catalog(async () => new Response('{')).templates.list()).toBeNull();
  });

  it('offers none when the CLI has no --template, asking it once', async () => {
    const { run, templates } = catalog(async () => Response.json(MANIFEST), { cli: false });
    expect(await templates.list()).toBeNull();
    expect(await templates.cliSupportsTemplates()).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('asks the CLI again after it could not answer', async () => {
    const { run, templates } = catalog(async () => Response.json(MANIFEST));
    run.mockReturnValueOnce({ done: Promise.resolve({ exitCode: 1, stdout: '', stderr: 'oops' }) });
    expect(await templates.cliSupportsTemplates()).toBe(false);
    expect(await templates.cliSupportsTemplates()).toBe(true);
    expect(await templates.cliSupportsTemplates()).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('keeps an answer a few minutes', async () => {
    let now = 0;
    const { fetch, templates } = catalog(async () => Response.json(MANIFEST), {
      now: () => now,
    });
    await templates.list();
    now = 60_000;
    await templates.list();
    expect(fetch).toHaveBeenCalledTimes(1);
    now = 10 * 60_000;
    await templates.list();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
