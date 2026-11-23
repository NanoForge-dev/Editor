import type { SceneViewBox } from '../widgets/scene/scene-camera';

/** A shown 2D scene's camera, which the zoom and pan commands move. */
export interface SceneCamera {
  /** Whether the element (the focused one) is inside this scene view. */
  readonly contains: (element: Element | null) => boolean;
  /** Whether the scene is on screen: a visited screen stays mounted while hidden. */
  readonly visible: () => boolean;
  readonly change: (next: (view: SceneViewBox) => SceneViewBox) => void;
}

const cameras = new Set<SceneCamera>();

/** Adds a mounted scene view's camera; returns what removes it. */
export const addSceneCamera = (camera: SceneCamera): (() => void) => {
  cameras.add(camera);
  return () => cameras.delete(camera);
};

/**
 * Changes the view of the focused scene, or of the last one on screen (a command run from the
 * palette); false when no scene is on screen.
 */
export const changeSceneView = (
  next: (view: SceneViewBox) => SceneViewBox,
  focused: Element | null = document.activeElement,
): boolean => {
  const shown = [...cameras].filter((candidate) => candidate.visible());
  const camera = shown.find((candidate) => candidate.contains(focused)) ?? shown.at(-1);
  camera?.change(next);
  return !!camera;
};
