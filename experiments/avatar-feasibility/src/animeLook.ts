import * as THREE from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { createLookLayers, glsl, hidden, inkUniforms, inkVertex, isOutline, strip, vec, type LookMesh } from './lookLayers.js';

/** TV-anime shading for any VRM, made from the model's own textures: flat colour, one hard shadow, a clean
 * line, the fringe's shadow on the face, and eyes that show through the fringe. Nothing is painted or generated. */
type Part = 'eye' | 'line' | 'mouth' | 'face' | 'hair' | 'skin' | 'cloth';
type Source = THREE.MeshBasicMaterial & { emissive?: THREE.Color; emissiveMap?: THREE.Texture | null; emissiveIntensity?: number; outlineWidthMultiplyTexture?: THREE.Texture | null };

export function lookPart(material: string, faceMesh: boolean): Part {
  const name = material.replace(/^N\d\d_\d+_\w\w_/, '');
  if (/brow|lash|eye_?line|mayu|matsuge|眉|睫|まゆ|まつ/i.test(name)) return 'line';
  if (/iris|pupil|high_?light|eye|hitomi|瞳|目|白目/i.test(name)) return 'eye';
  if (/hair|kami|髪/i.test(name)) return 'hair';
  if (/mouth|teeth|tooth|tongue|kuchi|口|歯|舌/i.test(name)) return 'mouth';
  if (faceMesh) return 'face';
  if (/skin|hada|肌/i.test(name)) return 'skin';
  return 'cloth';
}

export interface AnimeLook {
  readonly enabled: boolean;
  readonly materials: THREE.Material[];
  setEnabled(value: boolean): void;
  /** All 0–1: pink cheeks, how open the eyes are, so shut ones do not show through the fringe, and how far the lips are apart. */
  face(blush: number, open: number, parted: number): void;
  dispose(): void;
}

export function createAnimeLook(vrm: VRM, height: number): AnimeLook {
  const lines = inkUniforms();
  const uniforms: Record<string, THREE.IUniform> = { ...lines, blush: { value: 0 }, eyesOverHair: { value: .5 }, eyesOpen: { value: 1 }, parted: { value: 0 } };
  const size = height / 1.6;
  // Where things are in the pose the mesh was made in.
  const skinned: THREE.SkinnedMesh[] = [];
  vrm.scene.traverse((node) => { if ((node as THREE.SkinnedMesh).isSkinnedMesh) skinned.push(node as THREE.SkinnedMesh); });
  const restOf = (name: VRMHumanBoneName) => {
    const bone = vrm.humanoid.getRawBoneNode(name);
    for (const mesh of skinned) {
      const index = bone ? mesh.skeleton.bones.indexOf(bone as THREE.Bone) : -1;
      if (index >= 0) return new THREE.Vector3().applyMatrix4(mesh.skeleton.boneInverses[index].clone().invert()).applyMatrix4(mesh.bindMatrixInverse);
    }
    return undefined;
  };
  const head = restOf('head'), neck = restOf('neck'), eyes = [restOf('leftEye'), restOf('rightEye')];
  const forward = vrm.meta.metaVersion === '0' ? -1 : 1;
  const inFront = head ? `(restPosition.z-${glsl(head.z)})*${glsl(forward)}>0.` : 'true';
  // The neck always sits in the chin's shadow.
  const neckShade = head && neck
    ? `light*=1.-smoothstep(${glsl(neck.y + .1 * (head.y - neck.y))},${glsl(neck.y + .45 * (head.y - neck.y))},restPosition.y);` : '';
  const faces = new Set<LookMesh>();
  for (const expression of vrm.expressionManager?.expressions ?? [])
    for (const bind of (expression as unknown as { binds?: Array<{ primitives?: LookMesh[] }> }).binds ?? []) for (const mesh of bind.primitives ?? []) faces.add(mesh);
  // The eyes and the chin, from the mesh itself.
  const pupils = [new THREE.Box3(), new THREE.Box3()], p = new THREE.Vector3();
  let chin = Infinity;
  for (const mesh of faces) {
    const position = mesh.geometry.attributes.position, index = mesh.geometry.index;
    const part = lookPart([mesh.material].flat()[0].name, true);
    if (part !== 'eye' && part !== 'face') continue;
    for (let i = 0; i < (index?.count ?? position.count); i++) {
      p.fromBufferAttribute(position, index ? index.getX(i) : i);
      if (part === 'eye') pupils[p.x > 0 ? 0 : 1].expandByPoint(p);
      else if (head && neck && Math.abs(p.x) < .008 * size && (p.z - head.z) * forward > .03 * size && p.y > neck.y) chin = Math.min(chin, p.y);
    }
  }
  const cheeks = pupils.flatMap((pupil, side) => {
    const bone = eyes.find((eye) => eye && (eye.x > 0) === (side === 0));
    // A model with the whole face in one piece still has eye bones, set back and closer together than the eyes.
    const at = !pupil.isEmpty() && pupil.max.y - pupil.min.y < .06 * size ? { x: pupil.getCenter(p).x * 1.22, y: pupil.min.y - .010 * size } : bone && { x: bone.x * 1.7, y: bone.y - .034 * size };
    return at ? [`cheek(restPosition.xy-vec2(${glsl(at.x)},${glsl(at.y)}))`] : [];
  });

  const attributes = 'varying vec3 restPosition;';
  const place = '#include <begin_vertex>\nrestPosition=position;';
  function material(source: Source, options: THREE.MeshBasicMaterialParameters, key: string, compile: (shader: THREE.WebGLProgramParametersWithUniforms) => void) {
    const next = new THREE.MeshBasicMaterial({
      map: source.map ?? null, color: source.color ?? 0xffffff, alphaTest: source.alphaTest || (source.transparent ? 0 : .01), side: source.side,
      transparent: source.transparent, opacity: source.opacity, depthWrite: source.depthWrite, vertexColors: false, toneMapped: false, ...options,
    });
    next.name = source.name;
    next.onBeforeCompile = (shader) => { Object.assign(shader.uniforms, uniforms); compile(shader); };
    next.customProgramCacheKey = () => `anime-${key}`;
    return next;
  }
  const own = 'vec3 b=pow(max(diffuseColor.rgb,vec3(0.)),vec3(1./2.2));';
  // The shadow is the model's own colour: warm on skin, cool and deeper on everything else.
  const shadow = (part: Part) => `float hi=max(b.r,max(b.g,b.b)),lo=min(b.r,min(b.g,b.b)),lum=dot(b,vec3(.3,.55,.15));
float skinny=${part === 'hair' ? '0.' : `smoothstep(.55,.72,b.r)*step(b.b,b.g+.02)*step(b.g,b.r)*smoothstep(.03,.09,b.r-b.b)*(1.-smoothstep(${part === 'cloth' ? '.38,.5' : '.6,.8'},hi-lo))`};
vec3 cool=b*mix(vec3(.60,.55,.66),vec3(.77,.77,.88),smoothstep(.55,.95,lum)*(1.-smoothstep(.12,.4,hi-lo)));
vec3 shade=mix(cool,b*vec3(.90,.73,.68),skinny);`;

  function painted(source: Source, mesh: LookMesh): THREE.Material {
    if (isOutline(source)) return hidden();
    const part = lookPart(source.name, faces.has(mesh)), glow = Boolean(source.emissiveMap) || Boolean(source.emissive && source.emissive.getHex());
    const next = material(source, {}, `${part}-${glow}-${Boolean(source.emissiveMap)}`, (shader) => {
      if (glow) Object.assign(shader.uniforms, { glowColor: { value: (source.emissive ?? new THREE.Color(1, 1, 1)).clone().multiplyScalar(source.emissiveIntensity ?? 1) }, glowMap: { value: source.emissiveMap ?? null } });
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${attributes}varying vec3 celNormal;`)
        .replace('#include <begin_vertex>', place)
        .replace('#include <project_vertex>', '#include <project_vertex>\n#ifdef USE_SKINNING\ncelNormal=normalize(transformedNormal);\n#else\ncelNormal=normalize(normalMatrix*normal);\n#endif');
      let body = `${own}vec3 c=b;`;
      if (part === 'face') body += cheeks.length ? `c=mix(c,c*vec3(1.,.70,.70),min(.8,(${cheeks.join('+')})*blush)*step(0.,${inFront.replace('>0.', '')}));` : '';
      // Between closed lips only a sliver of the mouth shows: that is the mouth's line.
      else if (part === 'mouth') body += `c=mix(${vec([.36, .15, .16])},c,smoothstep(.08,.34,parted));`;
      else if (part === 'hair' || part === 'skin' || part === 'cloth') body += `vec3 n=normalize(celNormal)*(gl_FrontFacing?1.:-1.);
float light=smoothstep(0.,.05,dot(n,normalize(vec3(-.42,.62,.66)))${part === 'hair' ? '+.06' : '-.06'});${part === 'hair' ? '' : neckShade}${shadow(part)}c=mix(shade,b,light);`;
      if (glow) body += `c+=pow(max(glowColor${source.emissiveMap && source.map ? '*texture2D(glowMap,vMapUv).rgb' : ''},vec3(0.)),vec3(1./2.2));`;
      shader.fragmentShader = strip(shader.fragmentShader)
        .replace('#include <common>', `#include <common>\nvarying vec3 restPosition;varying vec3 celNormal;uniform float blush,parted;${glow ? 'uniform vec3 glowColor;uniform sampler2D glowMap;' : ''}
float cheek(vec2 d){d/=${glsl(size)};float soft=1.-smoothstep(.2,1.,length(d/vec2(.021,.0125)));float hatch=smoothstep(.62,.8,abs(fract((d.x+d.y*.45)/.0085)*2.-1.))*(1.-smoothstep(.72,.95,length(d/vec2(.016,.0085))));return soft*.42+hatch*.34;}`)
        .replace('#include <colorspace_fragment>', `${body}\ngl_FragColor=vec4(c,${source.transparent ? 'diffuseColor.a' : '1.'});`);
    });
    // The face marks itself so the fringe's shadow lands only on it, and hair so eyes show through nothing else.
    if (!source.transparent) { next.stencilWrite = true; next.stencilRef = part === 'face' ? 1 : part === 'hair' ? 3 : 0; next.stencilZPass = THREE.ReplaceStencilOp; }
    return next;
  }

  // Only the outer line of the face: lips, lids and nose have their own drawing in the texture.
  const inside = head ? `if(${inFront}&&abs(restPosition.x)<${glsl(.05 * size)}&&restPosition.y>${glsl(Number.isFinite(chin) ? chin + .013 * size : head.y)})discard;` : '';
  function ink(source: Source, mesh: LookMesh): THREE.Material {
    const part = lookPart(source.name, faces.has(mesh));
    if (isOutline(source) || source.transparent || part === 'eye' || part === 'line' || part === 'mouth') return hidden();
    // Set back a little, so layers of cloth lying on each other do not show specks of it.
    return material(source, { side: THREE.BackSide, polygonOffset: true, polygonOffsetFactor: 1.5, polygonOffsetUnits: 4 }, `ink-${part === 'face'}-${part === 'hair'}`, (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${attributes}uniform vec2 inkViewport;uniform float inkPixels;`)
        .replace('#include <begin_vertex>', place)
        .replace('#include <project_vertex>', inkVertex((part === 'hair' ? .0006 : .0009) * size));
      shader.fragmentShader = strip(shader.fragmentShader).replace('#include <common>', '#include <common>\nvarying vec3 restPosition;').replace('#include <colorspace_fragment>', `${own}${part === 'face' ? inside : ''}gl_FragColor=vec4(mix(${vec([.13, .08, .11])},b*b*.42,.6),1.);`);
    });
  }

  function fringeShadow(source: Source, mesh: LookMesh): THREE.Material {
    if (isOutline(source) || lookPart(source.name, faces.has(mesh)) !== 'hair' || !head) return hidden();
    const next = material(source, { transparent: true, depthTest: false, depthWrite: false, blending: THREE.MultiplyBlending, premultipliedAlpha: true, alphaTest: .5 }, 'fringe', (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${attributes}`)
        .replace('#include <begin_vertex>', place)
        .replace('#include <project_vertex>', `#include <project_vertex>\ngl_Position=projectionMatrix*(mvPosition+vec4(${glsl(.003 * size)},${glsl(-.012 * size)},0.,0.)*length(modelViewMatrix[0].xyz));`);
      shader.fragmentShader = strip(shader.fragmentShader)
        .replace('#include <common>', '#include <common>\nvarying vec3 restPosition;')
        .replace('#include <colorspace_fragment>', `if(!(${inFront}))discard;gl_FragColor=vec4(.93,.78,.74,1.);`);
    });
    next.stencilWrite = true; next.stencilFunc = THREE.EqualStencilFunc; next.stencilRef = 1; next.stencilZPass = THREE.IncrementStencilOp;
    return next;
  }

  function eyesOverFringe(source: Source, mesh: LookMesh): THREE.Material {
    const part = lookPart(source.name, faces.has(mesh));
    if (isOutline(source) || part !== 'eye' && part !== 'line' || /white/i.test(source.name) || !faces.has(mesh)) return hidden();
    const next = material(source, { transparent: true, depthWrite: false, alphaTest: .02 }, `eyes-${part}`, (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${attributes}`)
        .replace('#include <begin_vertex>', place)
        .replace('#include <project_vertex>', `#include <project_vertex>\n{vec4 q=projectionMatrix*(mvPosition+vec4(0.,0.,${glsl(.04 * size)},0.)*length(modelViewMatrix[0].xyz));gl_Position.z=q.z/q.w*gl_Position.w;}`);
      shader.fragmentShader = strip(shader.fragmentShader)
        .replace('#include <common>', '#include <common>\nvarying vec3 restPosition;uniform float eyesOverHair,eyesOpen;')
        .replace('#include <colorspace_fragment>', `${own}gl_FragColor=vec4(b,diffuseColor.a*eyesOverHair${part === 'eye' ? '*eyesOpen' : ''});`);
    });
    next.stencilWrite = true; next.stencilFunc = THREE.EqualStencilFunc; next.stencilRef = 3;
    return next;
  }

  const layers = createLookLayers(vrm, painted, [
    { kind: 'ink', order: 0, make: ink }, { kind: 'fringe', order: 1, make: fringeShadow }, { kind: 'eyes', order: 40, make: eyesOverFringe },
  ], lines);
  return {
    get enabled() { return layers.enabled; },
    get materials() { return layers.materials; },
    setEnabled: layers.setEnabled,
    face(blush, open, parted) { uniforms.blush.value = blush; uniforms.eyesOpen.value = open; uniforms.parted.value = parted; },
    dispose: layers.dispose,
  };
}
