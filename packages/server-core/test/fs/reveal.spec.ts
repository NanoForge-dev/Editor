import { describe, expect, it } from 'vitest';

import { revealCommand } from '../../src/fs/reveal';

describe('revealCommand', () => {
  it('selects the entry in Finder, a folder too, so a .app bundle is never launched', () => {
    expect(revealCommand('/p/x.app', true, 'darwin')).toEqual(['open', ['-R', '/p/x.app']]);
    expect(revealCommand('/p/a.ts', false, 'darwin')).toEqual(['open', ['-R', '/p/a.ts']]);
  });

  it('opens Explorer on Windows and the folder elsewhere', () => {
    expect(revealCommand('C:\\p\\a.ts', false, 'win32')).toEqual([
      'explorer',
      ['/select,C:\\p\\a.ts'],
    ]);
    expect(revealCommand('C:\\p', true, 'win32')).toEqual(['explorer', ['C:\\p']]);
    expect(revealCommand('/p/a.ts', false, 'linux')).toEqual(['xdg-open', ['/p']]);
    expect(revealCommand('/p/src', true, 'linux')).toEqual(['xdg-open', ['/p/src']]);
  });
});
