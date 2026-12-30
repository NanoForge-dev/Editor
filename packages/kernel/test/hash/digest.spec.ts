import { afterEach, describe, expect, it, vi } from 'vitest';

import { digestHex, digestInJs } from '../../src/hash/digest';

const native = async (algorithm: string, bytes: Uint8Array<ArrayBuffer>) =>
  [...new Uint8Array(await crypto.subtle.digest(algorithm, bytes))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');

describe('digestHex', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(['SHA-1', 'SHA-256'] as const)(
    'computes %s in JavaScript as WebCrypto does, at every padding length',
    async (algorithm) => {
      for (const length of [...Array(130).keys(), 1000, 100_003]) {
        const bytes = Uint8Array.from({ length }, (_, i) => (i * 31 + length) & 0xff);
        expect(digestInJs(algorithm, bytes), `${length} bytes`).toBe(
          await native(algorithm, bytes),
        );
      }
    },
  );

  it('works on a page without crypto.subtle (plain http on the LAN)', async () => {
    const bytes = new TextEncoder().encode('é\n');
    vi.stubGlobal('crypto', {});
    expect(await digestHex('SHA-1', bytes)).toBe('6ee66ed9126aa6d0e594acd7c5a70bf6d0b06b78');
    expect(await digestHex('SHA-256', new Uint8Array())).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
  });
});
