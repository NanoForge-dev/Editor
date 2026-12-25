import { describe, expect, it } from 'vitest';

import { browserDataPrefix } from '../../src/cache/browser-data';

describe('browserDataPrefix', () => {
  it('is one per user of a hosted editor, and none on a local one', () => {
    const ada = { id: 'ada', name: 'Ada' };
    expect(browserDataPrefix({ mode: 'ONLINE', user: ada })).toBe('ada\0');
    expect(browserDataPrefix({ mode: 'ONLINE', user: null })).toBe('anonymous\0');
    expect(browserDataPrefix({ mode: 'OFFLINE', user: ada })).toBe('');
  });
});
