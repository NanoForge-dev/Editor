import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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

afterEach(() => {
  host.dispose();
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

const errors = () => entries.filter((entry) => entry.level === 4).map((entry) => entry.message);

describe('ServerPluginHost', () => {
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
});
