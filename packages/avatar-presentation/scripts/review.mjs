import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { internalMotions } from './review-gallery.mjs';
import { makeViewer } from './review-viewer.mjs';

const local = fileURLToPath(new URL('../', import.meta.url));
const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  model: { type: 'string' }, compare: { type: 'string' }, out: { type: 'string' },
  depths: { type: 'boolean' }, before: { type: 'string' }, source: { type: 'string' },
  seconds: { type: 'string' }, seated: { type: 'boolean' }, help: { type: 'boolean' },
}});
const root=values.source?resolve(values.source,'packages/avatar-presentation'):local;
const library=await import(pathToFileURL(join(root,'src/motionLibrary.mjs')));
const {normalizeMotion}=await import(pathToFileURL(join(root,'src/motionScript.mjs')));
const {MOTION_LIBRARY}=library;
const sourceLabel=resolve(root,'../..').split(/[\\/]/).pop()+' · '+git('rev-parse','--short','HEAD').toString().trim()+(git('status','--porcelain','--','src').length?' + edits':'');
console.log('Renderer',root,sourceLabel);
const internal=internalMotions(library);
if (values.help) {
  console.log('pnpm avatar:review [name | motion.json | float | idle | flight | native | interactions | windows | all] [--depths | --compare HEAD | --before old.json] [--seconds 3] [--source repository] [--model file.vrm] [--seated] [--out review.html]');
  console.log('Use windows for a native desktop placement replay (requires Cargo).');
  console.log('Use "flight" for airborne and rest poses, or "all" for the full gallery (requires FFmpeg).');
  console.log([...MOTION_LIBRARY,...internal].map(m => m.name).join(', '));
  process.exit(0);
}
if (positionals.length > 1) throw Error('Choose one motion per review.');
const input = positionals[0] ?? 'wave';
const asScript=m=>m.name.startsWith('travel-')?{...m,duration:m.name==='travel-dash'?1.8:4}:m;
function lookup(lib){
  return internalMotions(lib).find(m=>m.name===input) ??
    (lib.TRAVEL_LIBRARY && lib.MOTION_LIBRARY.find(m=>m.name===input));
}
const raw=lookup(library);
const custom = input.endsWith('.json') ? JSON.parse(await readFile(input, 'utf8')) : raw && asScript(raw);
if (values.before && (!input.endsWith('.json') || values.compare)) throw Error('Use --before old.json with a custom motion instead of --compare.');
const prior = values.before ? JSON.parse(await readFile(values.before, 'utf8')) : undefined;
const priorMotion = values.before ? normalizeMotion(prior) : null;
const rest = /^(idle|sitting|lying)(-alt)?$/.exec(input);
const special = !custom && (rest || ['float','all','flight','windows','interactions','native'].includes(input));
if(['all','flight'].includes(input) && (values.seated || values.compare || values.seconds)) throw Error('Use all with --model or --out only.');
if(['windows','interactions','native'].includes(input) && (values.seated || values.compare || values.depths || values.seconds)) throw Error('Use window reviews with --source, --model or --out only.');
if(values.depths && (values.before || values.compare || ['float','flight','all'].includes(input))) throw Error('Use --depths with one motion or resting pose and no baseline.');
const script = custom ?? MOTION_LIBRARY.find(m => m.name === input);
if (!special && !script) throw Error('Unknown motion. Run with --help to list names.');
const motion = special ? null : normalizeMotion(script);
if (values.seated && (motion?.stance === 'stand' || priorMotion?.stance === 'stand' || input === 'float')) throw Error('Choose a standing review for this motion.');
const seconds = Number(values.seconds ?? Math.max(.5, motion?.duration ?? (rest?4:3), priorMotion?.duration ?? 0));
if (!(seconds >= .5 && seconds <= 30)) throw Error('Choose 0.5 to 30 seconds.');
const name = motion?.name ?? input;
const output = resolve(values.out ?? join('.artifacts','avatar-review',name+'.html'));
if (!output.endsWith('.html')) throw Error('Output must be an HTML file.');
async function selectedModel() {
  if (values.model) return resolve(values.model);
  const base = process.env.APPDATA ?? (process.platform === 'darwin'
    ? join(homedir(),'Library','Application Support') : process.env.XDG_CONFIG_HOME ?? join(homedir(),'.config'));
  const app = join(base,'app.openrtc.avatar.desktop');
  if (existsSync(join(app,'avatar-picker.json'))) {
    const { model_id } = JSON.parse(await readFile(join(app,'avatar-picker.json'),'utf8'));
    if (/^[a-f0-9]{64}$/.test(model_id)) return join(app,'avatar','models',model_id+'.vrm');
  }
  throw Error('No selected desktop VRM. Pass --model path/to/model.vrm.');
}
const model = await selectedModel();
if (!existsSync(model) || !/\.vrm$/i.test(model)) throw Error('Missing VRM. Pass --model path/to/model.vrm.');

// Read only the renderer source tree at the requested revision. No checkout,
// historical build scripts or changes to the working tree are needed.
function git(...args) {
  return execFileSync('git',args,{cwd:root,maxBuffer:64*1024*1024,windowsHide:true});
}
async function bundle(revision) {
  const dir = revision ? await mkdtemp(join(root,'.review-')) : root;
  try {
    if (revision) {
      // Locate the renderer in the revision itself, even across directory moves.
      const paths = git('ls-tree','--full-tree','-rz','--name-only',revision).toString().split('\0');
      const entries = paths.filter(path => path.endsWith('/src/motionLibrary.mjs'));
      if (entries.length !== 1) throw Error('Cannot identify a unique avatar renderer at '+revision);
      const prefix = entries[0].slice(0, -'src/motionLibrary.mjs'.length);
      for (const path of paths) {
        if (!path.startsWith(prefix+'src/')) continue;
        const file = path.slice(prefix.length);
        if (file.includes('\\') || file.includes(':') || file.split('/').includes('..')) throw Error('Invalid renderer path');
        const dest = join(dir,file);
        await mkdir(dirname(dest),{recursive:true});
        await writeFile(dest,git('show',revision+':'+path));
      }
    }
    const result = await build({root:dir,configFile:false,envFile:false,logLevel:'error',
      build:{write:false,copyPublicDir:false,lib:{entry:join(dir,'src/renderer.ts'),formats:['iife'],name:'AvatarReview'}}});
    const code=result[0].output.find(item=>item.type==='chunk' && item.isEntry).code;
    // Resolve named scripts at the same revision as the renderer. Otherwise
    // the new keyframes would be passed into both halves of a comparison.
    if(revision && raw){
      const previous=lookup(await import(pathToFileURL(join(dir,'src/motionLibrary.mjs'))));
      if(!previous) throw Error('Motion not available at this revision: '+input);
      return {code,baseline:asScript(previous)};
    }
    if(rest?.[2]){
      const filename=input+(rest[1]==='idle'?'.fbx':'.json');
      const alternate='data:application/octet-stream;base64,'+(await readFile(join(dir,'src/assets/mate',filename))).toString('base64');
      return {code,alternate,filename};
    }
    return {code};
  } finally {
    if (revision) await rm(dir,{recursive:true,force:true});
  }
}

// Step the actual Three.js animation loop on a fixed clock. Read pixels in
// the same task as render(), before WebGL discards the drawing buffer.
async function capture(browser, source, script, clip, depth, trace) {
  const page = await browser.newPage({reducedMotion:'no-preference'});
  try {
    await page.route(/^https?:/, route => route.request().url()==='https://review.invalid/'
      ? route.fulfill({contentType:'text/html',body:'<input type=file><div style="width:360px;height:420px"></div>'})
      : route.abort());
    await page.goto('https://review.invalid/');
    await page.locator('input').setInputFiles(model);
    const inDepth=script?.keys.some(k=>k.root?.z || k.root?.x || k.root?.pitch);
    await page.evaluate(scale=>{
      localStorage.setItem('assistant.avatar.model-scale.v1',String(scale));
      let seed=42;
      Math.random=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296);
      let id=0;
      const tasks=new Map();
      window.requestAnimationFrame=fn=>{tasks.set(++id,fn);return id;};
      window.cancelAnimationFrame=i=>tasks.delete(i);
      window.tick=time=>{
        const batch=[...tasks.values()];
        tasks.clear();
        if (!batch.length) throw Error('Renderer stopped before capture completed.');
        for(const fn of batch) fn(time);
      };
    },inDepth || (library.FLOATING && (clip?.travel || input==='float')) ? .56 :
      (clip?.filename==='lying-alt.json'||input==='lying-alt') ? .84 : 1.04);
    await page.addScriptTag({content:source.code});
    if(trace?.native){
      const {verifyNative}=await import('./verify-native.mjs');
      return await verifyNative(page,root,trace.native);
    }
    if(trace?.motion){
      const { captureInteraction }=await import('./review-interactions.mjs');
      return await page.evaluate(captureInteraction,trace.motion);
    }
    if(trace){
      const { captureWindows }=await import('./review-windows.mjs');
      return await page.evaluate(captureWindows,trace);
    }
    const pose=rest && {slot:rest[1],placement:{idle:0,sitting:1,lying:3}[rest[1]],alternate:source.alternate,filename:source.filename};
    return await page.evaluate(async ({input, custom, seconds, seated, fps, clip, pose, depth})=>{
      const host=document.querySelector('div');
      const api=window.AvatarReview.mountAvatarRenderer(host);
      if (!await api.loadModel(document.querySelector('input').files[0])) throw Error('VRM failed to load.');
      api.setViewport?.(host.getBoundingClientRect().toJSON());
      const placement=clip??pose;
      if(placement?.alternate) {
        const bytes=await (await fetch(placement.alternate)).arrayBuffer();
        await api.loadAnimation(new File([bytes],placement.filename),placement.slot);
      }
      if(placement?.placement) api.setPlacement(placement.placement);
      else if(seated) api.setPlacement(1);
      if(depth) api.setLocomotion({kind:'there',stage:'open',nearness:depth,progress:1,duration:1,facing:1});
      const canvas=host.querySelector('canvas');
      const sheet=document.createElement('canvas');
      sheet.width=host.clientWidth;sheet.height=host.clientHeight;
      const ctx=sheet.getContext('2d');
      const frames=[];
      let started=false;
      const start=Math.round(.75*fps), end=start+Math.round(seconds*fps);
      const fly=clip?.travel || input==='float';
      const warm=depth?4*fps:fps;
      for(let i=-warm;i<end+Math.ceil(1.25*fps);i++){
        if(i===start && !fly && (input!=='idle'||custom)) {
          if(clip?.wave) api.wave();
          else if(clip?.touch){
            if(input==='pat'){
              const head=api.geometry().head;
              api.touch({x:head.x+head.width/2,y:head.y+head.height/2});
            }else api.touch();
          }
          else api.playMotion(custom?{motion:custom,seconds}:{name:input,seconds});
        }
        if(input==='pester' && clip?.touch && [5,10,15].includes(i-start)) api.touch();
        if(fly && i>=start && i<end) api.setLocomotion({kind:input,progress:(i-start)/(end-start),duration:seconds,speed:120,facing:1});
        if(i===end && fly) api.setLocomotion(null);
        window.tick(1000+(i+warm)*1000/fps);
        if(depth && i>=0 && !(Math.abs(Number(host.dataset.nearness)-depth)<.015)) throw Error('Renderer did not hold depth '+depth+' at frame '+i+' (got '+host.dataset.nearness+').');
        if(i>=start && i<end && !started){
          const state=host.dataset;
          if(input==='idle'&&!custom) started=state.animation===(seated?'sitting':placement?.slot??'idle');
          else if(fly) started=state.locomotion===input;
          else if(clip?.wave) started=state.animation==='wave';
          else if(clip?.touch) started=state.reaction===input;
          else started=state.motion===(custom?.name??input);
        }
        if(i>=0 && clip){
          ctx.fillStyle='#e6eaf6';ctx.fillRect(0,0,sheet.width,sheet.height);
          ctx.drawImage(canvas,0,0,sheet.width,sheet.height);
          frames.push(sheet.toDataURL('image/jpeg',.94));
        }else if(i>=0) frames.push(canvas.toDataURL('image/webp',.88));
      }
      if(!started) throw Error('The requested motion did not start.');
      if(frames[0]===frames[start+4] || frames.some(f=>!f.startsWith(clip?'data:image/jpeg;':'data:image/webp;'))) throw Error('Blank or frozen capture.');
      api.dispose();
      return frames;
    },{input:rest?'idle':clip?.input??input,custom:script,seconds:clip?.seconds??seconds,seated:values.seated,fps,clip,pose,depth});
  } finally { await page.close(); }
}

const fps=24;
const revision=values.compare && git('rev-parse','--verify','--end-of-options',values.compare+'^{commit}').toString().trim();
const browser=await chromium.launch(process.env.AVATAR_REVIEW_BROWSER
  ? {executablePath:process.env.AVATAR_REVIEW_BROWSER}
  : {channel:process.platform==='win32'?'msedge':'chrome'});
try {
  const source=await bundle();
  if(input==='native'){
    if(process.platform!=='win32')throw Error('The disposable HWND check runs on Windows.');
    for(const native of ['drag','carry','resize'])console.log(await capture(browser,source,null,null,null,{native}));
  }else if(input==='interactions'){
    const { interactions,interactionViewer }=await import('./review-interactions.mjs');
    const clips=[];
    for(const item of interactions(library)){
      const frames=await capture(browser,source,null,null,null,item);
      clips.push({kind:item.kind,take:item.take,frames});
      console.log(item.motion.name,frames.length);
    }
    await mkdir(dirname(output),{recursive:true});
    await writeFile(output,interactionViewer(clips));
    console.log(output);
  }else if(input==='windows'){
    const { windowTrace, desktopViewer }=await import('./review-windows.mjs');
    const trace=windowTrace(root);
    const frames=await capture(browser,source,null,null,null,trace);
    await mkdir(dirname(output),{recursive:true});
    await writeFile(output,desktopViewer(trace,frames));
    console.log(output,frames.length+' frames');
  }else if(['all','flight'].includes(input)){
    const { gallery }=await import('./review-gallery.mjs');
    await gallery({root,output,fps,motions:MOTION_LIBRARY,internal:internal.map(asScript),sourceLabel,flight:input==='flight',capture:clip=>capture(browser,source,clip.script,clip)});
  }else{
    const previous=revision && await bundle(revision);
    const before=values.depths ? await capture(browser,source,custom,null,.6) : previous ? await capture(browser,previous,previous.baseline??custom)
      : prior ? await capture(browser,source,prior) : null;
    const after=await capture(browser,source,custom,null,values.depths?1:undefined);
    const html=makeViewer({before,after,depths:values.depths,fps,name,seconds,sourceLabel,revision:revision?.slice(0,8) ?? 'script',seated:!!values.seated});
    await mkdir(dirname(output),{recursive:true});
    await writeFile(output,html);
    console.log(output,after.length+' frames at '+fps+' fps',Math.round(html.length/1024)+' KiB');
  }
} finally { await browser.close(); }
