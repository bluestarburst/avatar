#!/usr/bin/env node
// Checks that avatar.openrtc.app serves this build: the landing, the browser
// controller at /app/, their headers, and static routing.
import {Resolver} from 'node:dns/promises';
import {request} from 'node:https';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
const built=path=>readFile(new URL(`../apps/avatar-web/dist/${path}`,import.meta.url));
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
let publicAddress;
async function published(path){
 const url=`https://avatar.openrtc.app${path}`;
 try{return await fetch(url,{signal:AbortSignal.timeout(15000)});}
 catch(error){
  // A newly provisioned domain can retain a negative result in the host resolver.
  // This verifies public DNS without modifying the machine or weakening TLS.
  if(error.cause?.code!=='ENOTFOUND')throw error;
  if(!publicAddress){
   const resolver=new Resolver({timeout:5000,tries:2});resolver.setServers(['1.1.1.1']);
   [publicAddress]=await resolver.resolve4('avatar.openrtc.app');
   console.warn('Host DNS is still unavailable; verifying public DNS with 1.1.1.1 and normal TLS validation.');
  }
  return await new Promise((resolve,reject)=>{
   const req=request(url,{family:4,lookup:(_host,options,callback)=>options.all?callback(null,[{address:publicAddress,family:4}]):callback(null,publicAddress,4)},res=>{
    const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('error',reject);
    res.on('end',()=>resolve(new Response(Buffer.concat(chunks),{status:res.statusCode,headers:res.headers})));
   });
   req.setTimeout(15000,()=>req.destroy(new Error('Published site request timed out')));
   req.on('error',reject);req.end();
  });
 }
}
const pages={'/':{file:'index.html',marker:'One assistant.'},'/app/':{file:'app/index.html',marker:'Chat · Avatar'},'/privacy/':{file:'privacy/index.html',marker:'Privacy Policy'},'/terms/':{file:'terms/index.html',marker:'Terms of Service'},'/support/':{file:'support/index.html',marker:'Avatar Support'}};
// A new deployment takes a few seconds to reach every edge.
async function current(path,file){
 for(let attempt=1;;attempt++){
  const response=await published(path);
  if(response.ok){const body=await response.text();if(digest(body)===digest(await built(file)))return{response,body};}
  if(attempt===6)throw Error(`Published ${path} differs from the built HTML (HTTP ${response.status})`);
  await new Promise(resolve=>setTimeout(resolve,10000));
 }
}
for(const [path,{file,marker}] of Object.entries(pages)){
 const {response,body}=await current(path,file);if(!body.includes(marker))throw Error(`Wrong page at ${path}`);
 const csp=response.headers.get('content-security-policy');
 if(path!=='/app/'&&!csp?.includes("frame-ancestors 'none'"))throw Error('Missing landing security headers');
 if(path==='/app/'&&(csp||!response.headers.get('x-robots-tag')?.includes('noindex')))throw Error('The web app must carry noindex and no landing CSP');
 if(response.headers.get('x-frame-options')!=='DENY')throw Error(`Published ${path} can be framed`);
}
// The web app's entry script must be this build, without the landing CSP
// (WASM workers and OpenRTC need unrestricted asset responses).
const appScript=String(await built('app/index.html')).match(/src="(\/assets\/app-[^"]+\.js)"/)?.[1];
if(!appScript)throw Error('The built web app has no entry script');
const expectedScript=digest(await built(appScript.slice(1)));
let script;
for(let attempt=1;;attempt++){
 script=await published(appScript);
 if(script.ok&&digest(Buffer.from(await script.arrayBuffer()))===expectedScript)break;
 if(attempt===6)throw Error('Published web app script differs from the build');
 await new Promise(resolve=>setTimeout(resolve,10000));
}
if(script.headers.get('content-security-policy'))throw Error('Web app assets must not carry the landing CSP');
for(const path of ['/robots.txt','/sitemap.xml']){const response=await published(path);if(!response.ok||!(await response.text()).includes('avatar.openrtc.app'))throw Error(`Wrong product at ${path}`);}
if((await published('/missing-avatar-page')).status!==404)throw Error('Missing route does not return 404');
console.log('Published Avatar landing and web app match the local build; headers and static routing verified.');
