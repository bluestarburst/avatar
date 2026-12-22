import * as THREE from 'three';
import type {VRM} from '@pixiv/three-vrm';
export interface SupportSurface {x:number;y:number;width:number;height:number;cornerRadius?:number}
/** Presentation-only mask: long hair sits behind an attached surface, including
 * strands pulled forward by spring physics. Other body materials remain visible.
 */
export function createHairSurfaceOcclusion(vrm:VRM,extra:readonly THREE.Material[]=[]){
 const surface={value:new THREE.Vector4()},radius={value:0},enabled={value:0};
 const materials=new Set<THREE.Material>();
 const all:THREE.Material[]=[...extra];
 vrm.scene.traverse(node=>{if((node as THREE.Mesh).isMesh)all.push(...[(node as THREE.Mesh).material].flat());});
  for(const material of all){
   if(!/hair|髪/i.test(material.name)||materials.has(material))continue;
   materials.add(material);const previous=material.onBeforeCompile,previousKey=material.customProgramCacheKey.bind(material);
   material.onBeforeCompile=(shader,renderer)=>{
    previous.call(material,shader,renderer);
    shader.uniforms.avatarSurface=surface;shader.uniforms.avatarSurfaceRadius=radius;shader.uniforms.avatarSurfaceEnabled=enabled;
    shader.fragmentShader='uniform vec4 avatarSurface;\nuniform float avatarSurfaceRadius;\nuniform float avatarSurfaceEnabled;\n'+shader.fragmentShader.replace(/void main\s*\(\s*\)\s*\{/,`void main() {
     vec2 surfaceDistance=abs(gl_FragCoord.xy-avatarSurface.xy)-avatarSurface.zw+vec2(avatarSurfaceRadius);
     float surfaceEdge=length(max(surfaceDistance,vec2(0.0)))+min(max(surfaceDistance.x,surfaceDistance.y),0.0)-avatarSurfaceRadius;
     if(avatarSurfaceEnabled>0.5&&surfaceEdge<0.0)discard;`);
   };
   material.customProgramCacheKey=()=>previousKey()+'-avatar-hair-surface-v1';material.needsUpdate=true;
  }
 return {update(rect:SupportSurface|null,viewport:SupportSurface,buffer:THREE.Vector2){
  enabled.value=rect&&[rect.x,rect.y,rect.width,rect.height].every(Number.isFinite)&&rect.width>0&&rect.height>0?1:0;
  if(!enabled.value||!rect)return;
  const sx=buffer.x/viewport.width,sy=buffer.y/viewport.height;
  surface.value.set((rect.x-viewport.x+rect.width/2)*sx,(viewport.height-(rect.y-viewport.y)-rect.height/2)*sy,rect.width*sx/2,rect.height*sy/2);
  radius.value=Math.max(0,Math.min(rect.cornerRadius??0,rect.width/2,rect.height/2))*Math.min(sx,sy);
 }};
}
