// Desktop installers are published to the signed desktop release repository.
export const RELEASE_REPO='bluestarburst/openrtc-assistant-releases';
export const RELEASES_URL=`https://github.com/${RELEASE_REPO}/releases`;
export type AvatarPlatform='macos'|'windows';
export interface AvatarDownload {version:string;url:string;name:string;size:number;platform:AvatarPlatform}
const INSTALLERS:[AvatarPlatform,(version:string)=>string[]][]=[
 ['macos',version=>[`Avatar_${version}_aarch64.dmg`,`OpenRTC.Assistant_${version}_aarch64.dmg`]],
 ['windows',version=>[`Avatar_${version}_x64-setup.exe`,`OpenRTC.Assistant_${version}_x64-setup.exe`]],
];
/** Only Avatar's signed desktop installers from its release repository qualify. */
export function avatarDownloads(value:unknown):AvatarDownload[]{
 if(!value||typeof value!=='object')return[];
 const release=value as Record<string,unknown>;
 if(release.draft||release.prerelease||!/^v\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/.test(String(release.tag_name)))return[];
 const version=String(release.tag_name).slice(1);
 if(!Array.isArray(release.assets))return[];
 return release.assets.flatMap((asset:unknown)=>{
  if(!asset||typeof asset!=='object')return[];const a=asset as Record<string,unknown>;
  const platform=INSTALLERS.find(([,names])=>typeof a.name==='string'&&names(version).includes(a.name))?.[0];
  if(typeof a.name!=='string'||!platform||!Number.isSafeInteger(a.size)||Number(a.size)<=0)return[];
  try{const url=new URL(String(a.browser_download_url));
   if(url.protocol!=='https:'||url.hostname!=='github.com'||url.username||url.password||url.search||url.hash||url.pathname!==`/${RELEASE_REPO}/releases/download/${release.tag_name}/${a.name}`)return[];
   return[{version,url:url.href,name:a.name,size:Number(a.size),platform}];
  }catch{return[];}
 });
}
