import { describe, expect, it, vi } from 'vitest';

import type { MenuEntry } from '@nanoforge-dev/editor-sdk/ui';

import type { ConsoleLine } from '../../../src/store/console-store';
import { GROUPS, groupOf, sourceLabel } from '../../../src/store/log-sources';
import { sourcesMenu } from '../../../src/widgets/console/console-filters';

/** The menu as it was built before #272 (one `lines.find` per source and group): the reference. */
const referenceMenu = (
  lines: readonly ConsoleLine[],
  hidden: readonly string[],
  toggle: (source: string) => void,
  showAll: () => void,
): MenuEntry[] => {
  const known = [...new Set([...lines.map((line) => line.source), ...hidden])].sort();
  const entries: MenuEntry[] = [];
  for (const group of GROUPS) {
    const sources = known.filter(
      (source) => lines.find((line) => line.source === source)?.group === group.id,
    );
    if (!sources.length) continue;
    entries.push({
      kind: 'submenu',
      label: group.label,
      items: sources.map((source) => ({
        kind: 'item',
        id: source,
        label: sourceLabel(source),
        checked: !hidden.includes(source),
        onSelect: () => toggle(source),
      })),
    });
  }
  if (hidden.length) {
    entries.push(
      { kind: 'separator' },
      { kind: 'item', id: 'all', label: 'Show every source', onSelect: showAll },
    );
  }
  return entries.length
    ? entries
    : [{ kind: 'item', id: 'none', label: 'No sources yet', disabled: true, onSelect: () => {} }];
};

const line = (id: number, source: string, group = groupOf(source)): ConsoleLine => ({
  id,
  time: id,
  level: 'info',
  source,
  group,
  text: `line ${id}`,
  count: 1,
});

const compare = (lines: readonly ConsoleLine[], hidden: readonly string[]) => {
  const run = (build: typeof sourcesMenu) => {
    const toggled: string[] = [];
    const showAll = vi.fn();
    const entries = build(lines, hidden, (source) => toggled.push(source), showAll);
    const select = (entry: MenuEntry): void => {
      if (entry.kind === 'submenu') entry.items.forEach(select);
      else if (entry.kind === 'item') entry.onSelect();
    };
    entries.forEach(select);
    return { entries: JSON.parse(JSON.stringify(entries)), toggled, showAll: showAll.mock.calls };
  };
  expect(run(sourcesMenu)).toEqual(run(referenceMenu));
};

describe('sourcesMenu', () => {
  it('builds the same menu as the reference on a varied buffer', () => {
    const sources = [
      'game:client',
      'game:server',
      'game:',
      'build:client',
      'cli:install',
      '@nanoforge/ecs',
      '@acme/hello',
      'editor',
      'zeta',
      'Alpha',
    ];
    const lines = Array.from({ length: 500 }, (_, i) =>
      line(i, sources[(i * 7) % sources.length]!),
    );
    /** A source whose first line is in another group: its first line wins. */
    lines.splice(3, 0, line(1000, 'moved', 'game'), line(1001, 'moved', 'build'));
    const hiddenSets = [
      [],
      ['game:client'],
      ['@acme/hello', 'zeta', 'zeta'],
      ['gone', 'game:server'],
      ['gone'],
    ];
    for (const hidden of hiddenSets) compare(lines, hidden);
  });

  it('builds the same menu as the reference with no lines', () => {
    compare([], []);
    compare([], ['gone']);
  });
});
