import { digestHex } from '@nanoforge-dev/editor-kernel';

/** The text of a source file, for hashing. */
export interface HashedSource {
  readonly path: string;
  readonly text: string;
}

/** `sha256-<hex>` over each source (path, NUL, text, NUL), sorted by path. */
export const sourceHash = async (sources: readonly HashedSource[]): Promise<string> => {
  const sorted = [...sources].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const text = sorted.map((source) => `${source.path}\0${source.text}\0`).join('');
  return `sha256-${await digestHex('SHA-256', new TextEncoder().encode(text))}`;
};
