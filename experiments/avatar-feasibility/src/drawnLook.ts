import * as THREE from 'three';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import type { VRM } from '@pixiv/three-vrm';
import { createFaceDirector, type DrawnFaceState } from './drawnFace.js';

/** Optional drawings carried inside a VRM as a glTF extension. Nothing is generated at runtime. */
export const DRAWN_LOOK_EXTENSION = 'AVATAR_drawn_look';
type Part = 'face' | 'hair' | 'skin' | 'cloth';
type RGB = [number, number, number];
interface DrawnPack {
  version: 1;
  /** Rest-pose box the drawings are addressed in: `(position - origin) / extent`. */
  origin: RGB; extent: number;
  /** One flat, straight-on drawing per expression, stuck to the face. */
  face: {
    window: { x: number; y: number; size: number }; maxZ: number; minY: number;
    eyes: [[number, number], [number, number]]; mouth: [number, number];
    drawings: Record<string, number>;
  };
  /** Drawn views projected onto the hair: colour left, rest position right. */
  hairViews: number[];
  materials: Record<string, { part: Part; base?: RGB; shade?: RGB; accent?: RGB; metal?: RGB; ink?: RGB }>;
  geometry: Array<{ position: number; hair?: number; depth?: number }>;
}
const VIEWS = 7;

const glsl = (value: number) => value.toFixed(5);
const vec = (value: RGB) => `vec3(${value.map(glsl).join(',')})`;
const isOutline = (material: THREE.Material) => /outline/i.test(material.name) || Boolean((material as { isOutline?: boolean }).isOutline);
const hidden = () => new THREE.MeshBasicMaterial({ visible: false });

/** Fragment helper shared by the face and the eye layer over the fringe. */
function faceSource(face: DrawnPack['face']) {
  const [left, right] = face.eyes;
  return `uniform sampler2D faceA,faceB,mouthA,mouthB,faceBlink;uniform float faceMix,mouthMix,mouthOn,blinkOn;uniform vec2 faceGaze;
float eyeWeight(vec2 u){vec2 a=(u-vec2(${glsl(left[0])},${glsl(left[1])}))/vec2(.165,.128),b=(u-vec2(${glsl(right[0])},${glsl(right[1])}))/vec2(.165,.128);return 1.-smoothstep(.86,1.,min(length(a),length(b)));}
vec4 drawnFace(vec2 u){
 // Only the iris follows the gaze: the shift fades out before the lids.
 vec2 a=(u-vec2(${glsl(left[0] + .017)},${glsl(left[1])}))/vec2(.088,.074),b=(u-vec2(${glsl(right[0] - .017)},${glsl(right[1])}))/vec2(.088,.074);
 vec2 e=u-faceGaze*(1.-smoothstep(.2,1.,min(length(a),length(b))));
 vec4 c=mix(texture2D(faceA,e),texture2D(faceB,e),faceMix);
 vec2 m=(u-vec2(${glsl(face.mouth[0])},${glsl(face.mouth[1])}))/vec2(.176,.112);
 c=mix(c,mix(texture2D(mouthA,u),texture2D(mouthB,u),mouthMix),(1.-smoothstep(.86,1.,length(m)))*mouthOn);
 return mix(c,texture2D(faceBlink,u),eyeWeight(u)*blinkOn);
}`;
}

export interface DrawnLook {
  readonly enabled: boolean;
  /** Every drawn material, so surface masking can cover the drawn hair too. */
  readonly materials: THREE.Material[];
  /** Swap appearance in place; pose, speech, hit testing and motion are untouched. */
  setEnabled(value: boolean): void;
  react(kind: string, elapsed: number): void;
  /** Reads the evaluated VRM expressions; call after they are set and before `vrm.update`. */
  update(elapsed: number, state: Omit<DrawnFaceState, 'values'>): string;
  /** The drawing replaces face morphs; call after `vrm.update`. */
  settle(): void;
  dispose(): void;
}

export async function createDrawnLook(gltf: GLTF, vrm: VRM): Promise<DrawnLook | null> {
  const parser = gltf.parser;
  const pack = (parser.json.extensions as Record<string, unknown> | undefined)?.[DRAWN_LOOK_EXTENSION] as DrawnPack | undefined;
  if (!pack || pack.version !== 1 || pack.hairViews.length !== VIEWS || !pack.face.drawings.neutral || !pack.face.drawings.blink) return null;
  const view = (index: number) => parser.getDependency('bufferView', index) as Promise<ArrayBuffer>;
  const textures: THREE.Texture[] = [];
  const texture = async (index: number) => {
    const image = await createImageBitmap(new Blob([await view(index)]), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    const next = new THREE.Texture(image);
    next.flipY = false; next.generateMipmaps = true;
    next.minFilter = THREE.LinearMipmapLinearFilter; next.magFilter = THREE.LinearFilter;
    next.colorSpace = THREE.NoColorSpace; next.needsUpdate = true;
    textures.push(next);
    return next;
  };
  const names = Object.keys(pack.face.drawings);
  const [faceTextures, hairTextures, attributes] = await Promise.all([
    Promise.all(names.map((name) => texture(pack.face.drawings[name]))),
    Promise.all(pack.hairViews.map(texture)),
    Promise.all(pack.geometry.map(async (entry) => ({
      position: entry.position,
      hair: entry.hair === undefined ? undefined : new Uint16Array(await view(entry.hair)),
      depth: entry.depth === undefined ? undefined : new Float32Array(await view(entry.depth)),
    }))),
  ]);
  const drawings = Object.fromEntries(names.map((name, index) => [name, faceTextures[index]]));

  const uniforms: Record<string, THREE.IUniform> = {
    faceA: { value: drawings.neutral }, faceB: { value: drawings.neutral }, mouthA: { value: drawings.neutral }, mouthB: { value: drawings.neutral },
    faceBlink: { value: drawings.blink }, faceMix: { value: 0 }, mouthMix: { value: 0 }, mouthOn: { value: 0 }, blinkOn: { value: 0 },
    faceGaze: { value: new THREE.Vector2() }, eyesOverHair: { value: .85 }, inkViewport: { value: new THREE.Vector2(1, 1) }, inkPixels: { value: 1 },
  };
  hairTextures.forEach((value, index) => { uniforms[`hairView${index}`] = { value }; });

  const { origin, extent, face } = pack;
  const rest = `vec3 p=(restPosition-${vec(origin)})/${glsl(extent)};`;
  const faceUV = `vec2((p.x-${glsl(face.window.x)})/${glsl(face.window.size)},1.-(p.y-${glsl(face.window.y)})/${glsl(face.window.size)})`;
  const inWindow = `(p.z<${glsl(face.maxZ)}||p.y<${glsl(face.minY)})`;
  const strip = (source: string) => source.replace('#include <opaque_fragment>', '').replace('#include <tonemapping_fragment>', '').replace('#include <premultiplied_alpha_fragment>', '');
  const attributesGLSL = 'attribute float drawnDepth;varying vec3 restPosition;';
  const place = '#include <begin_vertex>\nrestPosition=position;transformed.z+=drawnDepth;';
  const settings = (name: string) => pack.materials[name.replace(/ \(Instance\).*$/, '')];

  function material(source: THREE.MeshBasicMaterial, options: THREE.MeshBasicMaterialParameters, key: string, compile: (shader: THREE.WebGLProgramParametersWithUniforms) => void) {
    const next = new THREE.MeshBasicMaterial({ map: source.map ?? null, alphaTest: .5, side: THREE.DoubleSide, toneMapped: false, ...options });
    next.name = source.name;
    next.onBeforeCompile = (shader) => { Object.assign(shader.uniforms, uniforms); compile(shader); };
    next.customProgramCacheKey = () => `drawn-${key}-${source.map ? 1 : 0}`;
    return next;
  }

  function painted(source: THREE.MeshBasicMaterial): THREE.Material {
    const style = settings(source.name);
    if (!style || isOutline(source)) return hidden();
    const isHair = style.part === 'hair', isFace = style.part === 'face';
    const next = material(source, {}, `${style.part}-${source.name}`, (shader) => {
      const hairIn = isHair ? 'attribute vec4 hairA,hairB,hairC,hairD,hairE,hairF;varying vec4 hA,hB,hC,hD,hE,hF;' : '';
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${attributesGLSL}varying vec3 celNormal;${hairIn}`)
        .replace('#include <begin_vertex>', `${place}${isHair ? 'hA=hairA;hB=hairB;hC=hairC;hD=hairD;hE=hairE;hF=hairF;' : ''}`)
        .replace('#include <project_vertex>', '#include <project_vertex>\n#ifdef USE_SKINNING\ncelNormal=normalize(transformedNormal);\n#else\ncelNormal=normalize(normalMatrix*normal);\n#endif');
      const original = source.map ? 'pow(texture2D(map,vMapUv).rgb,vec3(1./2.2))' : 'vec3(.8)';
      // One hard-edged shadow from a fixed upper-left key light.
      const lit = 'vec3 n=normalize(celNormal)*(gl_FrontFacing?1.:-1.);float light=smoothstep(.0,.05,dot(n,normalize(vec3(-.42,.62,.66)))-.12);';
      let body: string, helpers = '';
      if (isHair) {
        helpers = `varying vec4 hA,hB,hC,hD,hE,hF;uniform sampler2D ${hairTextures.map((_, index) => `hairView${index}`).join(',')};
void addView(sampler2D t,vec3 q,vec3 p,float priority,inout vec4 o){q.xy=q.xy*2.-.5;if(q.x<0.||q.y<0.||q.x>1.||q.y>1.)return;vec3 r=texelFetch(t,ivec2(1024.+q.x*1024.,q.y*1024.),0).rgb;if(r.r+r.g+r.b<.01)return;
 float w=(1.-smoothstep(.02,.035,distance(r,p)))*pow(clamp(q.z,.02,1.),3.)*priority;w=pow(w,14.);o+=vec4(texture2D(t,vec2(min(q.x*.5,.4995),q.y)).rgb*w,w);}`;
        body = `vec4 o=vec4(0.);addView(hairView0,hA.xyz,p,1.8,o);addView(hairView1,vec3(hA.w,hB.xy),p,1.,o);addView(hairView2,vec3(hB.zw,hC.x),p,1.,o);addView(hairView3,hC.yzw,p,.9,o);addView(hairView4,hD.xyz,p,.9,o);addView(hairView5,vec3(hD.w,hE.xy),p,.9,o);addView(hairView6,vec3(hE.zw,hF.x),p,.9,o);
vec3 c;if(o.a<1e-20){vec3 b=${original};c=min(b.r,min(b.g,b.b))>.55?vec3(.90,.89,.92):mix(vec3(.26,.04,.09),vec3(.64,.13,.18),smoothstep(.25,.62,b.r));}else c=o.rgb/o.a;`;
      } else if (isFace) {
        helpers = faceSource(face);
        body = `vec3 c;if(${inWindow})c=drawnFace(${faceUV}).rgb;else{vec3 b=${original};c=mix(${vec(style.shade ?? [.84, .66, .5])},${vec(style.base ?? [.992, .949, .878])},smoothstep(.80,.90,dot(b,vec3(.2,.5,.3))));}`;
      } else {
        const base = style.base ?? [.2, .2, .24], shade = style.shade ?? [.1, .1, .13];
        body = `${lit}vec3 b=${original};float l=dot(b,vec3(.333));vec3 c=mix(${vec(shade)},${vec(base)},light);`;
        if (style.accent) body += `float red=smoothstep(.035,.06,b.r-b.b)*smoothstep(.09,.13,l);c=mix(c,${vec(style.accent)}*mix(.62,1.,light),red);`;
        if (style.metal) body += `c=mix(c,${vec(style.metal)}*mix(.7,1.,light),smoothstep(.27,.37,l)*(1.-smoothstep(.12,.2,b.r-b.b)));`;
        // The skin texture also carries the gloves; the neck always sits in the chin's shadow.
        if (style.part === 'skin') body = `${lit}vec3 b=${original};float l=dot(b,vec3(.333));float cover=1.-smoothstep(.34,.42,l);vec3 c=mix(${vec(shade)},${vec(base)},light*(1.-smoothstep(.18,.22,p.y)));c=mix(c,mix(vec3(.07,.065,.09),vec3(.135,.13,.17),light),cover);`;
      }
      shader.fragmentShader = strip(shader.fragmentShader)
        .replace('#include <common>', `#include <common>\nvarying vec3 restPosition;varying vec3 celNormal;\n${helpers}`)
        .replace('#include <colorspace_fragment>', `${rest}\n${body}\ngl_FragColor=vec4(c,1.);`);
    });
    // The face marks itself so the fringe's shadow lands only on it.
    next.stencilWrite = true; next.stencilRef = isFace ? 1 : 0; next.stencilZPass = THREE.ReplaceStencilOp;
    return next;
  }

  function ink(source: THREE.MeshBasicMaterial): THREE.Material {
    const style = settings(source.name);
    if (!style?.ink || isOutline(source)) return hidden();
    return material(source, { side: THREE.BackSide }, `ink-${style.ink.join()}`, (shader) => {
      // Model-space width, but never thinner than a clean line on screen.
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${attributesGLSL}uniform vec2 inkViewport;uniform float inkPixels;`)
        .replace('#include <begin_vertex>', place)
        .replace('#include <project_vertex>', `#include <project_vertex>
#ifdef USE_SKINNING
vec3 inkNormal=normalize(transformedNormal);
#else
vec3 inkNormal=normalize(normalMatrix*normal);
#endif
#ifdef FLIP_SIDED
inkNormal=-inkNormal;
#endif
{vec4 far=projectionMatrix*(mvPosition+vec4(inkNormal*.0011*length(modelViewMatrix[0].xyz),0.));vec2 d=(far.xy/far.w-gl_Position.xy/gl_Position.w)*inkViewport*.5;float s=length(d);if(s>1e-5)gl_Position.xy+=d/s*max(s,inkPixels)*2./inkViewport*gl_Position.w;}`);
      shader.fragmentShader = strip(shader.fragmentShader).replace('#include <colorspace_fragment>', `gl_FragColor=vec4(${vec(style.ink!)},1.);`);
    });
  }

  function fringeShadow(source: THREE.MeshBasicMaterial): THREE.Material {
    if (settings(source.name)?.part !== 'hair' || isOutline(source)) return hidden();
    const next = material(source, { transparent: true, depthTest: false, depthWrite: false, blending: THREE.MultiplyBlending, premultipliedAlpha: true }, 'fringe', (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${attributesGLSL}`)
        .replace('#include <begin_vertex>', place)
        .replace('#include <project_vertex>', '#include <project_vertex>\ngl_Position=projectionMatrix*(mvPosition+vec4(.003,-.013,0.,0.)*length(modelViewMatrix[0].xyz));');
      shader.fragmentShader = strip(shader.fragmentShader)
        .replace('#include <common>', '#include <common>\nvarying vec3 restPosition;')
        .replace('#include <colorspace_fragment>', `${rest}if(p.z>.5)discard;gl_FragColor=vec4(.90,.76,.66,1.);`);
    });
    next.stencilWrite = true; next.stencilFunc = THREE.EqualStencilFunc; next.stencilRef = 1; next.stencilZPass = THREE.IncrementStencilOp;
    return next;
  }

  function eyesOverFringe(source: THREE.MeshBasicMaterial): THREE.Material {
    if (settings(source.name)?.part !== 'face' || isOutline(source) || /mouth/i.test(source.name)) return hidden();
    return material(source, { transparent: true, depthWrite: false, alphaTest: .02 }, 'eyes', (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${attributesGLSL}`)
        .replace('#include <begin_vertex>', place)
        .replace('#include <project_vertex>', '#include <project_vertex>\n{vec4 q=projectionMatrix*(mvPosition+vec4(0.,0.,.045,0.)*length(modelViewMatrix[0].xyz));gl_Position.z=q.z/q.w*gl_Position.w;}');
      shader.fragmentShader = strip(shader.fragmentShader)
        .replace('#include <common>', `#include <common>\nvarying vec3 restPosition;uniform float eyesOverHair;\n${faceSource(face)}`)
        .replace('#include <colorspace_fragment>', `${rest}if(p.z>.5)discard;vec4 c=drawnFace(${faceUV});gl_FragColor=vec4(c.rgb,smoothstep(.1,.8,c.a)*eyesOverHair);`);
    });
  }

  type Skinned = THREE.Mesh | THREE.SkinnedMesh;
  const entries: Array<{ mesh: Skinned; model: THREE.Material | THREE.Material[]; drawn: THREE.Material | THREE.Material[]; layers: Skinned[] }> = [];
  const meshes: Skinned[] = [];
  vrm.scene.traverse((node) => { if ((node as THREE.Mesh).isMesh) meshes.push(node as Skinned); });
  const seen = new Map<THREE.Material, Map<string, THREE.Material>>();
  const convert = (value: THREE.Material | THREE.Material[], kind: string, make: (source: THREE.MeshBasicMaterial) => THREE.Material) => {
    const one = (source: THREE.Material) => {
      const cache = seen.get(source) ?? new Map<string, THREE.Material>();
      seen.set(source, cache);
      if (!cache.has(kind)) cache.set(kind, make(source as THREE.MeshBasicMaterial));
      return cache.get(kind)!;
    };
    return Array.isArray(value) ? value.map(one) : one(value);
  };
  for (const mesh of meshes) {
    const link = parser.associations.get(mesh) as { meshes?: number; primitives?: number } | undefined;
    const position = link?.meshes === undefined ? undefined : parser.json.meshes[link.meshes].primitives[link.primitives ?? 0].attributes.POSITION as number;
    const extra = attributes.find((entry) => entry.position === position);
    const count = mesh.geometry.attributes.position.count;
    const depth = extra?.depth?.length === count ? extra.depth : new Float32Array(count);
    mesh.geometry.setAttribute('drawnDepth', new THREE.BufferAttribute(depth, 1));
    if (extra?.hair?.length === count * 24) {
      const buffer = new THREE.InterleavedBuffer(extra.hair, 24);
      ['hairA', 'hairB', 'hairC', 'hairD', 'hairE', 'hairF'].forEach((name, index) => mesh.geometry.setAttribute(name, new THREE.InterleavedBufferAttribute(buffer, 4, index * 4, true)));
    }
    const model = mesh.material;
    const layer = (kind: string, order: number, make: (source: THREE.MeshBasicMaterial) => THREE.Material) => {
      const materials = convert(model, kind, make);
      if ([materials].flat().every((entry) => !entry.visible)) return [];
      const skinned = mesh as THREE.SkinnedMesh;
      const copy = skinned.isSkinnedMesh ? new THREE.SkinnedMesh(mesh.geometry, materials) : new THREE.Mesh(mesh.geometry, materials);
      if (skinned.isSkinnedMesh) (copy as THREE.SkinnedMesh).bind(skinned.skeleton, skinned.bindMatrix);
      copy.name = `${mesh.name}-${kind}`; copy.renderOrder = order; copy.frustumCulled = false;
      copy.position.copy(mesh.position); copy.quaternion.copy(mesh.quaternion); copy.scale.copy(mesh.scale);
      // Another surface may draw this scene at its own size, so measure per draw.
      if (kind === 'ink') copy.onBeforeRender = (renderer) => {
        const target = renderer.getCurrentViewport(viewport);
        uniforms.inkViewport.value.set(target.z, target.w);
        uniforms.inkPixels.value = Math.min(1.5, .62 * renderer.getPixelRatio());
      };
      copy.visible = false;
      return [copy as Skinned];
    };
    const layers = [...layer('ink', 0, ink), ...layer('fringe', 1, fringeShadow), ...layer('eyes', 2, eyesOverFringe)];
    entries.push({ mesh, model, drawn: convert(model, 'painted', painted), layers });
  }
  for (const { mesh, layers } of entries) for (const copy of layers) mesh.parent!.add(copy);

  const viewport = new THREE.Vector4();
  const director = createFaceDirector(names);
  // The iris moves inside the drawing, so the modelled eyeballs stay still.
  const eyeballs = (['leftEye', 'rightEye'] as const).flatMap((name) => {
    const node = vrm.humanoid.getRawBoneNode(name);
    return node ? [{ node, rest: node.quaternion.clone() }] : [];
  });
  let enabled = false;
  const look: DrawnLook = {
    get enabled() { return enabled; },
    get materials() { return [...seen.values()].flatMap((cache) => [...cache.values()]); },
    setEnabled(value) {
      enabled = value;
      for (const entry of entries) {
        entry.mesh.material = value ? entry.drawn : entry.model;
        for (const copy of entry.layers) copy.visible = value;
      }
    },
    react: (kind, elapsed) => director.react(kind, elapsed),
    update(elapsed, state) {
      const values: Record<string, number> = {};
      for (const name of ['happy', 'angry', 'sad', 'relaxed', 'surprised', 'blink', 'aa', 'ih', 'ou', 'ee', 'oh']) values[name] = vrm.expressionManager?.getValue(name) ?? 0;
      const frame = director.step(elapsed, { ...state, values });
      uniforms.faceA.value = drawings[frame.from]; uniforms.faceB.value = drawings[frame.face]; uniforms.faceMix.value = frame.mix;
      uniforms.mouthA.value = drawings[frame.mouthFrom]; uniforms.mouthB.value = drawings[frame.mouth]; uniforms.mouthMix.value = frame.mouthMix;
      uniforms.mouthOn.value = frame.mouthOn; uniforms.blinkOn.value = frame.blink;
      (uniforms.faceGaze.value as THREE.Vector2).set(frame.gazeX, frame.gazeY);
      return frame.face;
    },
    settle() {
      if (!enabled) return;
      for (const { node, rest } of eyeballs) node.quaternion.copy(rest);
      for (const { mesh, layers } of entries) if (mesh.morphTargetInfluences) {
        mesh.morphTargetInfluences.fill(0);
        for (const copy of layers) copy.morphTargetInfluences?.fill(0);
      }
    },
    dispose() {
      look.setEnabled(false);
      for (const { layers } of entries) for (const copy of layers) copy.removeFromParent();
      for (const cache of seen.values()) for (const value of cache.values()) value.dispose();
      for (const value of textures) { (value.image as ImageBitmap | null)?.close?.(); value.dispose(); }
    },
  };
  return look;
}
