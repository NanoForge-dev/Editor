import { describe, expect, it } from 'vitest';

import { HistoryService, applyTextEdits, compositeCommand } from '@nanoforge-dev/editor-history';
import { Emitter } from '@nanoforge-dev/editor-kernel';

import { DOCUMENT_EDITS } from '../../src/document/document-contributions';
import { previewOf } from '../../src/document/document-preview';
import { DocumentService, documentHistoryId } from '../../src/document/document-service';
import { fingerprint } from '../../src/document/document-service';
import type { DocumentBackend } from '../../src/document/document.type';
import { matchesGlob } from '../../src/document/match-glob';

/** Files in memory, hashed by fingerprint. */
const memoryBackend = (files: Record<string, string>): DocumentBackend => ({
  onDidChange: new Emitter<readonly string[]>().event,
  read: async (uri) => ({ text: files[uri] ?? '', hash: fingerprint(files[uri] ?? '') }),
  write: async (uri, text) => {
    files[uri] = text;
    return { hash: fingerprint(text) };
  },
});

describe('document history', () => {
  it('edits in the document context, with a preview, and restores after a reload', async () => {
    const files = { 'src/main.ts': 'const a = 1;\nconst b = 2;\nconst c = 3;\n' };
    const history = new HistoryService();
    const documents = new DocumentService(memoryBackend(files), history);

    await documents.edit('src/main.ts', [{ start: 23, end: 24, text: '20' }], { label: 'Set b' });
    expect(files['src/main.ts']).toBe('const a = 1;\nconst b = 20;\nconst c = 3;\n');
    const context = history.get(documentHistoryId('src/main.ts'))!;
    const [entry] = context.stack.state.past;
    expect(entry!.command.label).toBe('Set b');
    expect(entry!.command.preview).toEqual({
      title: 'src/main.ts',
      before: 'const a = 1;\nconst b = 2;\nconst c = 3;',
      after: 'const a = 1;\nconst b = 20;\nconst c = 3;',
    });

    const serialized = entry!.command.serialize!()!;
    expect(serialized.type).toBe(DOCUMENT_EDITS);
    const reloaded = new DocumentService(memoryBackend(files), new HistoryService());
    const restored = reloaded.restoreEditCommand(
      JSON.parse(JSON.stringify(serialized.data)),
      serialized.label,
    )!;
    expect(restored.preview?.after).toContain('const b = 20;');
    expect(await restored.isValid!()).toBe(true);
    await restored.undo();
    expect(files['src/main.ts']).toBe('const a = 1;\nconst b = 2;\nconst c = 3;\n');
  });

  it('saves one open document with unsaved changes', async () => {
    const documents = new DocumentService(memoryBackend({}), new HistoryService());
    const saved: string[] = [];
    const open = (uri: string, dirty: boolean) =>
      documents.register({
        uri,
        kind: 'text',
        onDidChange: () => ({ dispose: () => undefined }),
        dirty: { get: () => dirty, subscribe: () => () => undefined },
        getText: () => '',
        applyEdits: () => [],
        save: async () => void saved.push(uri),
        revert: async () => undefined,
      });
    open('a.ts', true);
    open('b.ts', true);
    open('c.ts', false);
    await documents.save('a.ts');
    await documents.save('c.ts');
    await documents.save('closed.ts');
    expect(saved).toEqual(['a.ts']);
  });

  it('previews only the changed lines and their neighbours', () => {
    const before = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
    const after = before.replace('line 15', 'line fifteen');
    expect(previewOf('a.ts', before, after)).toEqual({
      title: 'a.ts',
      before: 'line 14\nline 15\nline 16',
      after: 'line 14\nline fifteen\nline 16',
    });
  });
});

it('previews the start of a very long line only', () => {
  const { before, after } = previewOf('a.js', 'x'.repeat(100_000), 'y'.repeat(100_000));
  expect([before, after]).toEqual([`${'x'.repeat(300)}…`, `${'y'.repeat(300)}…`]);
});

describe('undo after a change made outside the history', () => {
  const FILE = 'const a = 1;\nconst b = 2;\nconst c = 3;\n// end\n';

  /** `a.ts` with three steps, one per line: a = 7, b = 8, c = 9. */
  const edited = async () => {
    const files: Record<string, string> = { 'a.ts': FILE };
    const history = new HistoryService();
    const documents = new DocumentService(memoryBackend(files), history);
    for (const [index, start] of [10, 23, 36].entries())
      await documents.edit('a.ts', [{ start, end: start + 1, text: `${7 + index}` }], {
        label: `Set ${index}`,
      });
    const { stack } = history.get(documentHistoryId('a.ts'))!;
    const change = (from: string, to: string) =>
      void (files['a.ts'] = files['a.ts']!.replace(from, () => to));
    return { files, history, documents, stack, change };
  };

  it('undoes and redoes every step around changes to other lines', async () => {
    const { files, stack, change } = await edited();
    change('const a', '// first\nconst a');
    change('// end', '// END');
    for (let i = 0; i < 3; i++) expect(await stack.undo()).toBe(true);
    const changed = `// first\n${FILE.replace('// end', '// END')}`;
    expect(files['a.ts']).toBe(changed);

    change('// first\n', '');
    for (let i = 0; i < 3; i++) expect(await stack.redo()).toBe(true);
    expect(files['a.ts']).toBe('const a = 7;\nconst b = 8;\nconst c = 9;\n// END\n');
  });

  it('undoes steps with changes made between them', async () => {
    const { files, documents, stack, change } = await edited();
    change('const a', '// first\nconst a');
    const start = files['a.ts']!.indexOf('// end');
    await documents.edit('a.ts', [{ start, end: start + 6, text: '// END' }], { label: 'End' });
    change('const c', '// third\nconst c');
    for (let i = 0; i < 4; i++) expect(await stack.undo()).toBe(true);
    expect(files['a.ts']).toBe(
      '// first\nconst a = 1;\nconst b = 2;\n// third\nconst c = 3;\n// end\n',
    );
  });

  it('clears the history when the lines of the step changed', async () => {
    const { files, stack, change } = await edited();
    change('c = 9', 'c = 95');
    expect(await stack.undo()).toBe(false);
    expect(files['a.ts']).toContain('const c = 95;');
    expect(stack.state.past).toHaveLength(0);
  });

  it('clears the history of a very long file changed anywhere', async () => {
    const files = { 'long.ts': `const a = 1;\n${'// line\n'.repeat(8_000)}` };
    const history = new HistoryService();
    const documents = new DocumentService(memoryBackend(files), history);
    await documents.edit('long.ts', [{ start: 10, end: 11, text: '7' }], { label: 'Set a' });
    const { stack } = history.get(documentHistoryId('long.ts'))!;
    expect(await stack.undo()).toBe(true);
    expect(await stack.redo()).toBe(true);
    files['long.ts'] += '// end\n';
    expect(await stack.undo()).toBe(false);
    expect(files['long.ts']).toContain('const a = 7;');
  });

  it('keeps the steps of an open file the user types in', async () => {
    const history = new HistoryService();
    const documents = new DocumentService(memoryBackend({}), history);
    let text = FILE;
    documents.register({
      uri: 'open.ts',
      kind: 'text',
      onDidChange: () => ({ dispose: () => undefined }),
      dirty: { get: () => true, subscribe: () => () => undefined },
      getText: () => text,
      applyEdits: (edits) => {
        const result = applyTextEdits(text, edits);
        text = result.text;
        return result.inverse;
      },
      save: async () => undefined,
      revert: async () => undefined,
    });
    await documents.edit('open.ts', [{ start: 10, end: 11, text: '7' }], { label: 'Set a' });
    text += 'typed';
    expect(await history.undo(documentHistoryId('open.ts'))).toBe(true);
    expect(text).toBe(`${FILE}typed`);
  });

  it('does not redo a line the code editor put back already', async () => {
    const { files, documents, stack } = await edited();
    const line = '\nconst d = 4;';
    const end = files['a.ts']!.indexOf('\n// end');
    await documents.edit('a.ts', [{ start: end, end, text: line }], { label: 'Add d' });
    const added = files['a.ts']!;
    await stack.undo();
    files['a.ts'] = added;
    expect(await stack.redo()).toBe(false);
    expect(files['a.ts']).toBe(added);
  });

  it('keeps the steps of the other files in a history of several', async () => {
    const { files, history, documents } = await edited();
    files['b.ts'] = 'const x = 1;\n';
    const { stack } = history.registerContext({ id: 'scenes', label: 'Scenes' });
    const set = (uri: string) =>
      compositeCommand(`Set ${uri}`, [
        documents.editCommand(uri, [{ start: 10, end: 11, text: '5' }], { label: 'Set' }),
      ]);
    await stack.push(set('a.ts'));
    await stack.push(set('b.ts'));
    files['b.ts'] += '// by hand\n';
    expect(await stack.undo()).toBe(true);
    expect(await stack.undo()).toBe(true);
    expect(files['b.ts']).toBe('const x = 1;\n// by hand\n');
    expect(files['a.ts']).toContain('const a = 7;');
  });

  it('restores steps without the text of the file, for the very text they left', async () => {
    const { files, stack, change } = await edited();
    const { data, label } = stack.state.past.at(-1)!.command.serialize!()!;
    expect(JSON.stringify(data)).not.toContain('const a');
    const restore = () =>
      new DocumentService(memoryBackend(files)).restoreEditCommand(data, label)!;
    change('// end', '// END');
    expect(await restore().isValid!()).toBe(false);
    await expect(restore().undo()).rejects.toThrow('changed since');
    expect(files['a.ts']).toContain('const c = 9;');
    change('// END', '// end');
    await restore().undo();
    expect(files['a.ts']).toContain('const c = 3;');
  });
});

describe('matchesGlob', () => {
  it('reads **/ as folders, never as part of a file name', async () => {
    const dotfiles = '**/{.*,*rc,Dockerfile,LICENSE,Makefile}';
    for (const path of ['.env', 'apps/client/.eslintrc', 'Dockerfile', 'apps/server/.prettierrc'])
      expect(matchesGlob(dotfiles, path), path).toBe(true);
    for (const path of ['logo.png', 'apps/client/assets/logo.png', 'src/main.ts'])
      expect(matchesGlob(dotfiles, path), path).toBe(false);

    expect(matchesGlob('**/*.{png,jpg}', 'logo.png')).toBe(true);
    expect(matchesGlob('**/*.{png,jpg}', 'a/b/logo.jpg')).toBe(true);
    expect(matchesGlob('src/**/*.ts', 'src/main.ts')).toBe(true);
    expect(matchesGlob('src/**/*.ts', 'src/a/b/main.ts')).toBe(true);
    expect(matchesGlob('src/*.ts', 'src/a/main.ts')).toBe(false);
  });

  it('reads a comma outside braces as a plain character', () => {
    expect(matchesGlob('a,b', 'a,b')).toBe(true);
    expect(matchesGlob('a,b', 'a')).toBe(false);
    expect(matchesGlob('a,b', 'xb')).toBe(false);
    expect(matchesGlob('src/{a,b}.ts', 'src/b.ts')).toBe(true);
  });
});
