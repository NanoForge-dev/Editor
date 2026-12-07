import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type LogEntry, LoggerService, type PluginManifest } from '@nanoforge-dev/editor-kernel';
import { RpcRouter } from '@nanoforge-dev/editor-rpc';

import type { LocatedPlugin, PluginSourceKind } from '../../src/plugin/plugin-sources';
import { ServerPluginHost } from '../../src/plugin/server-plugins';
import type { RequestContext } from '../../src/session/auth';

/** What the fixture server entries did, in order (`<label> on`, `<label> off`). */
const events = ((globalThis as { __serverPluginEvents?: string[] }).__serverPluginEvents ??= []);

let root: string;
let logs: LoggerService;
let entries: LogEntry[];
let host: ServerPluginHost;

beforeEach(() => {
  root = mkdtempSync(join(import.meta.dirname, '../.tmp-server-plugins-'));
  events.length = 0;
  logs = new LoggerService();
  entries = [];
  logs.addSink((entry) => entries.push(entry));
  host = new ServerPluginHost(new RpcRouter<RequestContext>(), {}, logs);
});

afterEach(async () => {
  /** Stops what the test left running before its folders go, a shadowed copy run again included. */
  while (host.active.length) await Promise.all(host.active.map((name) => host.deactivate(name)));
  rmSync(root, { recursive: true, force: true });
});

interface FixtureOptions {
  /** Code run by `activate` / `deactivate`, after the event is recorded. */
  readonly activate?: string;
  readonly deactivate?: string;
}

let folders = 0;

/** Writes a plugin folder whose server entry records its events, and locates it. */
const plugin = (
  source: PluginSourceKind,
  name: string,
  label: string,
  options: FixtureOptions = {},
): LocatedPlugin => {
  const dir = join(root, `${folders++}-${label}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'server.js'),
    `const events = globalThis.__serverPluginEvents;
export const activate = async (context) => { events.push('${label} on'); ${options.activate ?? ''} };
export const deactivate = async () => { events.push('${label} off'); ${options.deactivate ?? ''} };
`,
  );
  const manifest = { name, version: '1.0.0', entry: { server: 'server.js' } } as PluginManifest;
  return {
    source,
    dir,
    manifest,
    listing: { source, baseUrl: `/plugins/${source}/${name}/1.0.0/`, manifest },
  };
};

/** Code that makes a fixture's `activate` wait for the last `gate()` to be released. */
const GATED = 'await globalThis.__serverPluginGate;';

const gate = () => {
  let release!: () => void;
  (globalThis as { __serverPluginGate?: Promise<void> }).__serverPluginGate = new Promise<void>(
    (resolve) => (release = resolve),
  );
  return release;
};

const errors = () => entries.filter((entry) => entry.level === 4).map((entry) => entry.message);

describe('ServerPluginHost', () => {
  it('runs a server entry once, even when asked again while it activates', async () => {
    const a = plugin('installed', '@acme/a', 'A');
    await Promise.all([host.activate(a), host.activate(a)]);
    await host.activate(a);
    expect(events).toEqual(['A on']);
    expect(host.active).toEqual(['@acme/a']);
  });

  it('ignores a plugin with no server entry', async () => {
    const a = plugin('installed', '@acme/a', 'A');
    await host.activate({ ...a, manifest: { ...a.manifest!, entry: {} } });
    expect(host.active).toEqual([]);
  });

  it('does not keep a server entry whose activate throws, and logs it', async () => {
    await host.activate(
      plugin('installed', '@acme/a', 'A', { activate: 'throw new Error("boom")' }),
    );
    expect(host.active).toEqual([]);
    expect(errors()).toEqual(['Server entry failed to activate']);
  });

  it('refuses a contract outside the plugin namespace, and keeps no handler', async () => {
    const router = new RpcRouter<RequestContext>();
    host = new ServerPluginHost(router, {}, logs);
    const contract = (namespace: string) =>
      `context.implement({ namespace: '${namespace}', methods: {} }, {});`;
    await host.activate(
      plugin('installed', '@acme/a', 'A', { activate: contract('plugin.@acme/b') }),
    );
    expect(host.active).toEqual([]);
    await host.activate(
      plugin('installed', '@acme/a', 'A2', { activate: contract('plugin.@acme/a') }),
    );
    expect(host.active).toEqual(['@acme/a']);
  });

  it('shadows an installed copy with the project copy, then runs it again', async () => {
    const installed = plugin('installed', '@acme/a', 'installed');
    const project = plugin('project', '@acme/a', 'project');
    await host.activate(installed);
    await host.syncProject([project]);
    expect(events).toEqual(['installed on', 'installed off', 'project on']);

    await host.syncProject([]);
    expect(events.slice(3)).toEqual(['project off', 'installed on']);
    expect(host.active).toEqual(['@acme/a']);
  });

  it('runs the shadowed copy again when the project copy is deactivated by folder', async () => {
    const installed = plugin('installed', '@acme/a', 'installed');
    const project = plugin('project', '@acme/a', 'project');
    await host.activate(installed);
    await host.activate(project);

    await host.deactivate('@acme/a', join(root, 'elsewhere'));
    expect(events.at(-1)).toBe('project on');
    await host.deactivate('@acme/a', project.dir);
    expect(events.slice(-2)).toEqual(['project off', 'installed on']);
  });

  it('does not run a shadowed copy that was removed meanwhile', async () => {
    const installed = plugin('installed', '@acme/a', 'installed');
    const project = plugin('project', '@acme/a', 'project');
    await host.activate(installed);
    await host.activate(project);
    await host.deactivate('@acme/a', installed.dir);
    await host.deactivate('@acme/a');
    expect(events.at(-1)).toBe('project off');
    expect(host.active).toEqual([]);
  });

  it('stops only the plugins of the previous project', async () => {
    const shared = plugin('installed', '@acme/shared', 'shared');
    const a = plugin('project', '@acme/a', 'A');
    const b = plugin('project', '@acme/b', 'B');
    await host.activate(shared);
    await host.syncProject([a]);
    await host.syncProject([b]);
    expect(events).toEqual(['shared on', 'A on', 'A off', 'B on']);
    expect(host.active.sort()).toEqual(['@acme/b', '@acme/shared']);
  });

  it('waits for an activation in progress before stopping it', async () => {
    const a = plugin('project', '@acme/a', 'A', {
      activate: 'await new Promise((resolve) => setTimeout(resolve, 20));',
    });
    const activating = host.activate(a);
    await host.deactivate('@acme/a');
    await activating;
    expect(events).toEqual(['A on', 'A off']);
    expect(host.active).toEqual([]);
  });

  /** #255: the error of a deactivate stopped the switch to the next project. */
  it('starts the next project when a deactivate throws, and logs the error', async () => {
    const a = plugin('project', '@acme/a', 'A', { deactivate: 'throw new Error("boom")' });
    const b = plugin('project', '@acme/b', 'B');
    await host.syncProject([a]);
    await expect(host.syncProject([b])).resolves.toBeUndefined();
    expect(host.active).toEqual(['@acme/b']);
    expect(errors()).toEqual(['Server entry failed to deactivate']);
  });

  it('runs the shadowed copy again when the project copy fails to deactivate', async () => {
    const installed = plugin('installed', '@acme/a', 'installed');
    const project = plugin('project', '@acme/a', 'project', {
      deactivate: 'throw new Error("boom")',
    });
    await host.activate(installed);
    await host.syncProject([project]);
    await host.syncProject([]);
    expect(events.at(-1)).toBe('installed on');
    expect(host.active).toEqual(['@acme/a']);
  });

  it('replaces a copy whose deactivate throws', async () => {
    const installed = plugin('installed', '@acme/a', 'installed', {
      deactivate: 'throw new Error("boom")',
    });
    await host.activate(installed);
    await expect(host.activate(plugin('project', '@acme/a', 'project'))).resolves.toBeUndefined();
    expect(events.at(-1)).toBe('project on');
  });

  it('runs a project copy asked for while the installed copy activates', async () => {
    const installed = plugin('installed', '@acme/a', 'installed', {
      activate: 'await new Promise((resolve) => setTimeout(resolve, 20));',
    });
    const project = plugin('project', '@acme/a', 'project');
    await Promise.all([host.activate(installed), host.syncProject([project])]);
    expect(events).toEqual(['installed on', 'installed off', 'project on']);
  });

  it('starts the next project when a subscription fails to dispose, and logs the error', async () => {
    const a = plugin('project', '@acme/a', 'A', {
      activate: 'context.subscriptions.add({ dispose() { throw new Error("boom"); } });',
    });
    const b = plugin('project', '@acme/b', 'B');
    await host.syncProject([a]);
    await expect(host.syncProject([b])).resolves.toBeUndefined();
    expect(host.active).toEqual(['@acme/b']);
    expect(errors()).toEqual(['Server entry failed to dispose its subscriptions']);
  });

  it('does not run a project copy asked for before its project closed', async () => {
    const release = gate();
    const installed = plugin('installed', '@acme/a', 'installed', { activate: GATED });
    const activating = host.activate(installed);
    const project = host.activate(plugin('project', '@acme/a', 'project'));
    const closing = host.syncProject([]);
    release();
    await Promise.all([activating, project, closing]);
    expect(events).toEqual(['installed on']);
    expect(host.active).toEqual(['@acme/a']);
  });

  it('does not keep a project copy still activating when its project closed', async () => {
    const release = gate();
    const project = host.activate(plugin('project', '@acme/a', 'project', { activate: GATED }));
    const closing = host.syncProject([]);
    release();
    await Promise.all([project, closing]);
    expect(host.active).toEqual([]);
  });

  it('stops a project copy still activating behind an installed copy asked for later', async () => {
    const release = gate();
    const opening = host.syncProject([
      plugin('project', '@acme/a', 'project', { activate: GATED }),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const installing = host.activate(plugin('installed', '@acme/a', 'installed'));
    const closing = host.syncProject([]);
    release();
    await Promise.all([opening, installing, closing]);
    expect(events).toEqual(['project on', 'project off', 'installed on']);
    expect(host.active).toEqual(['@acme/a']);
  });

  it('stops the project copy run again after a dev copy failed, when its project closed', async () => {
    const release = gate();
    const project = plugin('project', '@acme/a', 'project', {
      activate: `if (events.filter((event) => event === 'project on').length === 2) ${GATED}`,
    });
    await host.syncProject([project]);
    const failing = host.activate(
      plugin('dev', '@acme/a', 'dev', { activate: 'throw new Error("boom")' }),
    );
    await vi.waitFor(
      () => expect(events.filter((event) => event === 'project on')).toHaveLength(2),
      { timeout: 5_000 },
    );
    const closing = host.syncProject([]);
    release();
    await Promise.all([failing, closing]);
    expect(events.at(-1)).toBe('project off');
    expect(host.active).toEqual([]);
    expect(errors()).toEqual(['Server entry failed to activate']);
  });

  it('runs the installed copy again when the project copy fails to activate', async () => {
    const installed = plugin('installed', '@acme/a', 'installed');
    await host.activate(installed);
    await host.syncProject([
      plugin('project', '@acme/a', 'project', { activate: 'throw new Error("boom")' }),
    ]);
    expect(events.at(-1)).toBe('installed on');
    expect(host.active).toEqual(['@acme/a']);
    expect(errors()).toEqual(['Server entry failed to activate']);
  });

  it('keeps the project copy when the installed copy is updated, and runs the new one after', async () => {
    const installed = plugin('installed', '@acme/a', 'installed');
    const project = plugin('project', '@acme/a', 'project');
    await host.activate(installed);
    await host.syncProject([project]);

    await host.deactivate('@acme/a', installed.dir);
    await host.activate({ ...installed, manifest: { ...installed.manifest!, version: '2.0.0' } });
    expect(events.slice(-1)).toEqual(['project on']);

    await host.syncProject([]);
    expect(events.slice(-2)).toEqual(['project off', 'installed on']);
  });

  it('does not wait for the activation of another plugin to sync a project', async () => {
    const release = gate();
    const hung = host.activate(plugin('installed', '@acme/x', 'hung', { activate: GATED }));
    const synced = host.syncProject([plugin('project', '@acme/b', 'B')]);
    const first = await Promise.race([synced.then(() => 'synced'), hung.then(() => 'hung')]);
    release();
    await Promise.all([hung, synced]);
    expect(first).toBe('synced');
  });

  it('keeps the project copy over another installed copy asked for at the same time', async () => {
    await host.activate(plugin('installed', '@acme/a', 'installed'));
    await Promise.all([
      host.activate(plugin('project', '@acme/a', 'project')),
      host.activate(plugin('installed', '@acme/a', 'updated')),
    ]);
    expect(events.at(-1)).toBe('project on');

    await host.syncProject([]);
    expect(events.slice(-2)).toEqual(['project off', 'updated on']);
  });

  it('does not start a project copy when a newer sync closed its project', async () => {
    const project = plugin('project', '@acme/a', 'project');
    await Promise.all([host.syncProject([project]), host.syncProject([])]);
    expect(host.active).toEqual([]);

    const release = gate();
    const one = plugin('project', '@acme/one', 'one', { activate: GATED });
    const opening = host.syncProject([one, plugin('project', '@acme/two', 'two')]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const closing = host.syncProject([]);
    release();
    await Promise.all([opening, closing]);
    expect(events).not.toContain('two on');
    expect(host.active).toEqual([]);
  });

  it('keeps a dev copy over the project copy asked for meanwhile', async () => {
    await host.activate(plugin('dev', '@acme/a', 'dev'));
    await host.syncProject([plugin('project', '@acme/a', 'project')]);
    expect(events).toEqual(['dev on']);

    await host.syncProject([]);
    await host.deactivate('@acme/a');
    expect(events).toEqual(['dev on', 'dev off']);
  });

  it('stops every server entry on dispose', async () => {
    await host.activate(plugin('installed', '@acme/a', 'A'));
    await host.activate(plugin('installed', '@acme/b', 'B'));
    host.dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events.slice(2).sort()).toEqual(['A off', 'B off']);
    expect(host.active).toEqual([]);
  });

  it('runs no shadowed copy again on dispose', async () => {
    await host.activate(plugin('installed', '@acme/a', 'installed'));
    await host.syncProject([plugin('project', '@acme/a', 'project')]);
    host.dispose();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events.at(-1)).toBe('project off');
    expect(host.active).toEqual([]);
  });
});
