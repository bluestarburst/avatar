import * as THREE from 'three';

/**
 * How far off the camera stands. It comes in close for a motion made towards the
 * glass, with a wider lens so she stays the same size. Only this moves it nearer
 * or further: she turns her face to it, so a frame with it anywhere else shows as
 * her head snapping aside.
 */
export function createCloseCamera(camera: THREE.PerspectiveCamera, at: () => { centre: number; rest: number; closest: number }) {
  const fov = camera.fov, half = Math.tan(THREE.MathUtils.degToRad(fov / 2));
  let close = 0;
  /** Stand where it should for how close it is now. Safe to ask at any time. */
  function settle() {
    const { centre, rest, closest } = at();
    const distance = 1 / THREE.MathUtils.lerp(1 / rest, 1 / Math.min(rest, closest), close);
    camera.position.z = centre + distance;
    camera.fov = 2 * THREE.MathUtils.radToDeg(Math.atan(half * rest / distance));
    camera.updateProjectionMatrix();
  }
  return {
    settle,
    /** 0 is where it rests, 1 as close as it comes. */
    lean(weight: number) { if (!weight && !close) return; close = weight; settle(); },
    /** Its own lens again, before a new character is measured with it. */
    reset() { close = 0; camera.fov = fov; },
  };
}
