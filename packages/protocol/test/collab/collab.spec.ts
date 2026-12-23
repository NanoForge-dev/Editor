import { describe, expect, it } from 'vitest';

import {
  CollabContract,
  CollabDocumentEvent,
  CollabDocumentMessage,
  CollabFiles,
  PRESENCE_COLORS,
  PresenceState,
} from '../../src';

describe('collab messages', () => {
  it('names the generation in every message, and never an author', () => {
    const update = new Uint8Array([0, 0]);
    expect(
      CollabDocumentMessage.parse({
        type: 'update',
        generation: 'g',
        update,
        author: { id: 'boss', name: 'Not me' },
      }),
    ).toEqual({ type: 'update', generation: 'g', update });
    for (const message of [
      { type: 'update', update },
      { type: 'sync', generation: 'g', vector: 'text' },
      { type: 'save', generation: 'g', request: -1 },
      { type: 'saved', generation: 'g' },
    ])
      expect(CollabDocumentMessage.safeParse(message).success).toBe(false);
  });

  it('sends nothing of an author but who they are', () => {
    const author = { id: 'user-ada', name: 'ada', email: 'ada@nanoforge.test' };
    expect(CollabDocumentEvent.parse({ type: 'deleted', author })).toEqual({
      type: 'deleted',
      author: { id: 'user-ada', name: 'ada' },
    });
  });

  it('joins files of the project only', () => {
    const { params } = CollabContract.streams.document;
    expect(params.safeParse({ project: 'gw-project-1', path: 'src/main.ts' }).success).toBe(true);
    expect(params.safeParse({ project: 'gw-project-1', path: '../main.ts' }).success).toBe(false);
  });

  it('lists files of the project only', () => {
    expect(CollabFiles.parse({ open: ['src/main.ts'], unsaved: [] })).toEqual({
      open: ['src/main.ts'],
      unsaved: [],
    });
    expect(CollabFiles.safeParse({ open: ['../main.ts'], unsaved: [] }).success).toBe(false);
  });
});

describe('presence state', () => {
  const state = {
    user: { id: 'user-ada', name: 'ada' },
    color: 3,
    file: 'src/main.ts',
    selection: { anchor: { line: 2, column: 1 }, head: { line: 2, column: 5 } },
    entity: { file: 'client/main.ts', name: 'player' },
  };

  it('reads what a tab tells, and nothing of its user but who they are', () => {
    expect(
      PresenceState.parse({ ...state, user: { ...state.user, email: 'ada@nanoforge.test' } }),
    ).toEqual(state);
    expect(
      PresenceState.parse({ ...state, file: null, selection: null, entity: null }),
    ).toMatchObject({ file: null });
  });

  it('refuses a color out of the palette, a css color, a path out of the project', () => {
    for (const broken of [
      { color: PRESENCE_COLORS },
      { color: 'red' },
      { file: '../secret.ts' },
      { selection: { anchor: { line: 0, column: 1 }, head: { line: 1, column: 1 } } },
      { entity: { file: 'client/main.ts' } },
      { entity: { file: '/etc/passwd', name: 'player' } },
      { user: undefined },
    ])
      expect(PresenceState.safeParse({ ...state, ...broken }).success).toBe(false);
  });
});
