import { describe, expect, it } from 'vitest';

import { PRESENCE_PALETTE, PRESENCE_TEXT, presenceColor } from '../../src/theme/presence-palette';
import { nanoforgeDark, nanoforgeLight } from '../../src/theme/tokens';

/** WCAG relative luminance of a `#rrggbb` color. */
const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((index) => {
    const channel = parseInt(hex.slice(index, index + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light! + 0.05) / (dark! + 0.05);
};

/** Where cursors, selections and marks are drawn: the editor, panels, chrome and lists. */
const BACKGROUNDS = ['bg', 'surface', 'raised', 'sunken'] as const;
/** `PRESENCE_COLORS` of the protocol: a tab's color is an index below it. */
const PRESENCE_COLORS = 8;

describe('presence palette', () => {
  it('has a color for each index of the presence state', () => {
    expect(PRESENCE_PALETTE).toHaveLength(PRESENCE_COLORS);
    expect(new Set(PRESENCE_PALETTE).size).toBe(PRESENCE_COLORS);
    expect(presenceColor(PRESENCE_COLORS + 1)).toBe(PRESENCE_PALETTE[1]);
  });

  describe.each([nanoforgeDark, nanoforgeLight])('on $label', (theme) => {
    it.each(PRESENCE_PALETTE)('%s stands 3:1 on every editor and panel background', (color) => {
      for (const background of BACKGROUNDS)
        expect(contrast(color, theme.colors[background]), background).toBeGreaterThanOrEqual(3);
    });
  });

  it.each(PRESENCE_PALETTE)('a name stays readable on %s', (color) => {
    expect(contrast(PRESENCE_TEXT, color)).toBeGreaterThanOrEqual(4.5);
  });
});
