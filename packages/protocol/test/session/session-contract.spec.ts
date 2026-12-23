import { describe, expect, it } from 'vitest';

import { DisplayName, SessionInfo } from '../../src/session/session.schema';

describe('session contract', () => {
  it('takes a display name of one line of plain text', () => {
    expect(DisplayName.parse('  Ada Lovelace ')).toBe('Ada Lovelace');
    expect(DisplayName.parse('Zoë-42 (team)')).toBe('Zoë-42 (team)');
    for (const name of ['', '   ', 'a'.repeat(41), 'two\nlines', 'tab\there', 'hidden\u202Eright'])
      expect(DisplayName.safeParse(name).success).toBe(false);
  });

  it('reads a session without the guest flag as no guest', () => {
    const info = SessionInfo.parse({ mode: 'OFFLINE', version: '1', user: null, loginUrl: null });
    expect(info.guest).toBe(false);
  });
});
