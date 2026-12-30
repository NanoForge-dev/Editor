/**
 * The colors of the tabs on a project (presence, ADR 0008), one per palette index of a tab's
 * presence state. One palette for both themes: each color stands 3:1 against the editor and panel
 * backgrounds of both (`bg`, `surface`, `raised`, `sunken`), and white text stands 4.5:1 on it.
 * A color never goes alone: a name goes with it.
 */
export const PRESENCE_PALETTE: readonly string[] = [
  '#de2020',
  '#ac5e19',
  '#877013',
  '#138426',
  '#127f76',
  '#1d73c9',
  '#8d4de6',
  '#d11e95',
];

/** Text drawn on a presence color: a name label, an initial. */
export const PRESENCE_TEXT = '#ffffff';

/** The color of a palette index; an index out of the palette wraps. */
export const presenceColor = (index: number): string =>
  PRESENCE_PALETTE[
    ((index % PRESENCE_PALETTE.length) + PRESENCE_PALETTE.length) % PRESENCE_PALETTE.length
  ]!;
