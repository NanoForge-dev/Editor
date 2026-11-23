import { describe, expect, it, vi } from 'vitest';

import { decode, encode } from '../../src/codec/codec';

describe('codec', () => {
  it('round-trips binary, dates and plain JSON', () => {
    const bytes = new Uint8Array(70_000).map((_, i) => i % 256);
    const value = { bytes, when: new Date('2026-09-26T10:00:00Z'), nested: [{ a: 1 }, null] };
    const decoded = decode<typeof value>(encode(value));
    expect(decoded.bytes).toBeInstanceOf(Uint8Array);
    expect(decoded.bytes).toEqual(bytes);
    expect(decoded.when).toEqual(value.when);
    expect(decoded.nested).toEqual(value.nested);
  });

  it('writes the same base64 as btoa', () => {
    const bytes = new Uint8Array(100_001).map((_, i) => (i * 31) % 256);
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    expect(encode({ bytes, buffer: bytes.buffer })).toBe(
      JSON.stringify({ bytes: { $bin: btoa(binary) }, buffer: { $bin: btoa(binary) } }),
    );
    expect(encode(new Uint8Array(0))).toBe('{"$bin":""}');
  });

  it('falls back to btoa without a native toBase64', async () => {
    const bytes = new Uint8Array(70_000).map((_, i) => (i * 7) % 256);
    const expected = encode(bytes);
    const native = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'toBase64')!;
    delete (Uint8Array.prototype as Partial<Uint8Array>).toBase64;
    try {
      vi.resetModules();
      const codec = await import('../../src/codec/codec');
      expect(codec.encode(bytes)).toBe(expected);
    } finally {
      Object.defineProperty(Uint8Array.prototype, 'toBase64', native);
    }
  });

  it('keeps objects that only look like tags if they have other keys', () => {
    expect(decode(encode({ $bin: 'x', other: 1 }))).toEqual({ $bin: 'x', other: 1 });
  });
});
