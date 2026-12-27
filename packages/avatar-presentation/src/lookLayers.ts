import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';

export type LookMesh = THREE.Mesh | THREE.SkinnedMesh;
type Make = (source: THREE.MeshBasicMaterial, mesh: LookMesh) => THREE.Material;
export interface LookLayer { kind: string; order: number; make: Make }

export const isOutline = (material: THREE.Material) => /outline/i.test(material.name) || Boolean((material as { isOutline?: boolean }).isOutline);
export const hidden = () => new THREE.MeshBasicMaterial({ visible: false });
export const glsl = (value: number) => value < 0 ? `(${value.toFixed(5)})` : value.toFixed(5);
export const vec = (value: readonly number[]) => `vec3(${value.map(glsl).join(',')})`;
/** The look writes display colours itself. */
export const strip = (source: string) => source.replace('#include <opaque_fragment>', '').replace('#include <tonemapping_fragment>', '').replace('#include <premultiplied_alpha_fragment>', '');

/** Pushes the back faces out for a clean line: `width` in model space, but never thinner on screen than `inkPixels`. */
export const inkVertex = (width: number) => `#include <project_vertex>
#ifdef USE_SKINNING
vec3 inkNormal=normalize(transformedNormal);
#else
vec3 inkNormal=normalize(normalMatrix*normal);
#endif
#ifdef FLIP_SIDED
inkNormal=-inkNormal;
#endif
{vec4 far=projectionMatrix*(mvPosition+vec4(inkNormal*${glsl(width)}*length(modelViewMatrix[0].xyz),0.));vec2 d=(far.xy/far.w-gl_Position.xy/gl_Position.w)*inkViewport*.5;float s=length(d);if(s>1e-5)gl_Position.xy+=d/s*max(s,inkPixels)*2./inkViewport*gl_Position.w;}`;
export const inkUniforms = () => ({ inkViewport: { value: new THREE.Vector2(1, 1) }, inkPixels: { value: 1 } });

export interface LookLayers {
  readonly enabled: boolean;
  /** Every material the look made, so surface masking can cover the drawn hair too. */
  readonly materials: THREE.Material[];
  readonly meshes: readonly LookMesh[];
  setEnabled(value: boolean): void;
  dispose(): void;
}

/** Swaps every surface of a model for another look, with extra passes on top, and puts the model's own materials back. */
export function createLookLayers(vrm: VRM, surface: Make, extras: readonly LookLayer[], uniforms: ReturnType<typeof inkUniforms>): LookLayers {
  const meshes: LookMesh[] = [];
  vrm.scene.traverse((node) => { if ((node as THREE.Mesh).isMesh) meshes.push(node as LookMesh); });
  const made = new Set<THREE.Material>();
  const convert = (mesh: LookMesh, make: Make) => {
    const one = (source: THREE.Material) => { const next = make(source as THREE.MeshBasicMaterial, mesh); made.add(next); return next; };
    return Array.isArray(mesh.material) ? mesh.material.map(one) : one(mesh.material);
  };
  const viewport = new THREE.Vector4();
  const entries = meshes.map((mesh) => {
    const layers = extras.flatMap(({ kind, order, make }) => {
      const materials = convert(mesh, make);
      if ([materials].flat().every((entry) => !entry.visible)) return [];
      const skinned = mesh as THREE.SkinnedMesh;
      const copy = skinned.isSkinnedMesh ? new THREE.SkinnedMesh(mesh.geometry, materials) : new THREE.Mesh(mesh.geometry, materials);
      if (skinned.isSkinnedMesh) (copy as THREE.SkinnedMesh).bind(skinned.skeleton, skinned.bindMatrix);
      copy.name = `${mesh.name}-${kind}`; copy.renderOrder = order; copy.frustumCulled = false;
      copy.position.copy(mesh.position); copy.quaternion.copy(mesh.quaternion); copy.scale.copy(mesh.scale);
      // One set of weights: the line follows the mouth and lids it is drawn round.
      copy.morphTargetInfluences = mesh.morphTargetInfluences; copy.morphTargetDictionary = mesh.morphTargetDictionary;
      // Another surface may draw this scene at its own size, so measure per draw.
      if (kind === 'ink') copy.onBeforeRender = (renderer) => {
        const target = renderer.getCurrentViewport(viewport);
        uniforms.inkViewport.value.set(target.z, target.w);
        uniforms.inkPixels.value = Math.min(1.5, .62 * renderer.getPixelRatio());
      };
      copy.visible = false;
      return [copy as LookMesh];
    });
    return { mesh, model: mesh.material, look: convert(mesh, surface), layers };
  });
  for (const { mesh, layers } of entries) for (const copy of layers) mesh.parent!.add(copy);
  let enabled = false;
  const setEnabled = (value: boolean) => {
    enabled = value;
    for (const entry of entries) {
      entry.mesh.material = value ? entry.look : entry.model;
      for (const copy of entry.layers) copy.visible = value;
    }
  };
  return {
    get enabled() { return enabled; },
    get materials() { return [...made]; },
    meshes, setEnabled,
    dispose() {
      setEnabled(false);
      for (const { layers } of entries) for (const copy of layers) copy.removeFromParent();
      for (const material of made) material.dispose();
    },
  };
}
