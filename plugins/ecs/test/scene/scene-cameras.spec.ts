import { describe, expect, it } from 'vitest';

import { addSceneCamera, changeSceneView } from '../../src/scene/scene-cameras';
import { FIT, type SceneViewBox } from '../../src/widgets/scene/scene-camera';

const camera = (inside: object, visible = true) => {
  let view: SceneViewBox = FIT;
  const remove = addSceneCamera({
    contains: (element) => element === inside,
    visible: () => visible,
    change: (next) => (view = next(view)),
  });
  return { view: () => view, remove };
};

const right = (view: SceneViewBox) => ({ ...view, x: view.x + 1 });

describe('scene cameras', () => {
  it('moves the focused scene, else the last one shown, else nothing', () => {
    const first = {};
    const second = {};
    expect(changeSceneView(right, null)).toBe(false);
    const a = camera(first);
    const b = camera(second);
    expect(changeSceneView(right, first as Element)).toBe(true);
    expect(a.view().x).toBe(FIT.x + 1);
    expect(b.view().x).toBe(FIT.x);
    changeSceneView(right, null);
    expect(b.view().x).toBe(FIT.x + 1);
    a.remove();
    b.remove();
    expect(changeSceneView(right, null)).toBe(false);
  });

  it('leaves a hidden scene alone, even when it holds the focus', () => {
    const inside = {};
    const hidden = camera(inside, false);
    expect(changeSceneView(right, inside as Element)).toBe(false);
    expect(hidden.view().x).toBe(FIT.x);
    hidden.remove();
  });
});
