import { describe, expect, it } from 'vitest';

import { CollabContract, CollabDocumentEvent, CollabDocumentMessage, CollabFiles } from '../../src';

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
