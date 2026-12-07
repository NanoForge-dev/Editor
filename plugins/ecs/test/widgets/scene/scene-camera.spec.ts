import { describe, expect, it } from 'vitest';

import {
  FIT,
  isFitted,
  panBy,
  zoomAround,
  zoomCentered,
  zoomOf,
} from '../../../src/widgets/scene/scene-camera';

describe('scene camera', () => {
  it('starts fitted at zoom 1', () => {
    expect(isFitted({ ...FIT })).toBe(true);
    expect(zoomOf(FIT)).toBe(1);
  });

  it('zooms in around the point, keeping it in place', () => {
    const point = { x: 400, y: 300 };
    const view = zoomAround(FIT, point, -1);
    expect(zoomOf(view)).toBeCloseTo(1.15);
    expect((point.x - view.x) / view.width).toBeCloseTo((point.x - FIT.x) / FIT.width);
    expect(isFitted(view)).toBe(false);
  });

  it('stops at the zoom limits', () => {
    let view = FIT;
    for (let i = 0; i < 100; i += 1) view = zoomAround(view, { x: 0, y: 0 }, 1);
    expect(zoomOf(view)).toBeCloseTo(0.1);
  });
});

describe('scene camera keys', () => {
  const centre = (view: typeof FIT) => [view.x + view.width / 2, view.y + view.height / 2];

  it('zooms in and out around the centre of the view', () => {
    const view = zoomCentered(FIT, 1);
    expect(zoomOf(view)).toBeCloseTo(1.15);
    expect(centre(view)[0]).toBeCloseTo(centre(FIT)[0]!);
    expect(centre(view)[1]).toBeCloseTo(centre(FIT)[1]!);
    expect(zoomOf(zoomCentered(view, -1))).toBeCloseTo(1);
  });

  it('pans by a tenth of the view, keeping the zoom', () => {
    const view = panBy(FIT, 1, -2);
    expect(view.x).toBeCloseTo(FIT.x + FIT.width / 10);
    expect(view.y).toBeCloseTo(FIT.y - (FIT.height / 10) * 2);
    expect(zoomOf(view)).toBe(1);
  });
});
