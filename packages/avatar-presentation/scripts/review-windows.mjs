import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

export function windowTrace(root){
  const stdout=execFileSync('cargo',['test','--lib','export_window_review','--','--ignored','--nocapture'],{
    cwd:join(root,'native/tauri-plugin-assistant-avatar-overlay'), encoding:'utf8', windowsHide:true
  });
  const line=stdout.split(/\r?\n/).find(s=>s.startsWith('WINDOW_REVIEW='));
  if(!line) throw Error('The selected checkout lacks the native window review fixture. Try --source ../avatar.');
  return JSON.parse(line.slice('WINDOW_REVIEW='.length));
}

// Runs in the same fixed-clock browser as single-motion reviews.
export async function captureWindows(trace){
  const host=document.querySelector('div');
  const api=window.AvatarReview.mountAvatarRenderer(host);
  if(!await api.loadModel(document.querySelector('input').files[0])) throw Error('VRM failed to load.');
  api.setViewport(host.getBoundingClientRect().toJSON());
  const canvas=host.querySelector('canvas'), small=document.createElement('canvas');
  small.width=216;small.height=252;
  const ctx=small.getContext('2d'), frames=[];
  let waved=false;
  for(let i=-30;i<trace.length;i++){
    const {motion,chapter}=trace[Math.max(0,i)];
    api.setLocomotion(motion);
    if(chapter===2 && motion.nearness<.79 && !waved){api.playMotion({name:'wave'});waved=true;}
    window.tick(1000+(i+30)*1000/15);
    if(i<0)continue;
    ctx.clearRect(0,0,216,252);
    ctx.drawImage(canvas,0,0,216,252);
    frames.push({image:small.toDataURL('image/webp',.86),wave:host.dataset.motion==='wave',near:Number(host.dataset.nearness)});
  }
  api.dispose();
  if(!frames.some(f=>f.wave)||!frames.some(f=>f.near<.65))throw Error('Missing wave or depth change');
  return frames;
}

export function desktopViewer(trace,frames){
  if(!trace.length || frames.length!==trace.length)throw Error('Incomplete window replay');
  const data=JSON.stringify(trace.map((t,i)=>({...t,...frames[i]}))).replaceAll('<','\\u003c');
  return `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width, initial-scale=1">
<style>
*{box-sizing:border-box}html,body{margin:0;font:14px system-ui;color:#202942;background:#f6f7fb}
header,nav,footer{display:flex;align-items:center;gap:8px;padding:10px 12px}header{justify-content:space-between}small{color:#586580}
main{position:relative;aspect-ratio:1920/1032;overflow:hidden;container-type:inline-size;background:radial-gradient(ellipse at 86% 80%,#f5d6c8,transparent 56%),linear-gradient(135deg,#99b7ee,#cec8ef 62%,#fce6cc)}
article{position:absolute;background:#fff;border-radius:.8cqw;overflow:hidden;box-shadow:0 1cqw 3cqw #1f294043;border:1px solid #66749160;font-size:1.6cqw}
.bar{display:flex;padding:1.1cqw 1.6cqw;background:#f0f3fa;gap:1cqw;align-items:center;font-weight:600}
.bar:before{content:'';width:1.6cqw;height:1.6cqw;background:#5969db;border-radius:.45cqw}
.bar span{margin-left:auto;font-size:1.4cqw}
section{display:flex;height:100%}aside{padding:2cqw 1.4cqw;background:#f6f7fb;color:#64718e;width:14cqw;line-height:2.6;flex:none}
aside b{color:#4b50ad}section>div{padding:2cqw 3cqw;width:100%}h2{font-size:2.6cqw;margin:.6cqw 0 2cqw}p{color:#596581;line-height:1.7}
.banner{height:10cqw;background:radial-gradient(circle at 75% 35%,#fff3ba 0 2cqw,transparent 2.1cqw),linear-gradient(155deg,transparent 53%,#698f9c 53%),linear-gradient(32deg,#527c83 40%,#bfe1ed 40%);border-radius:.7cqw}
img{position:absolute;width:20%;transform:translate(-50%,-50%);pointer-events:none}
button,select{font:inherit;color:inherit;background:white;border:1px solid #d4d9e8;border-radius:8px;padding:6px 10px;cursor:pointer}
button[aria-pressed=true],#play{color:white;background:#3947aa;border-color:#3947aa}
nav{flex-wrap:wrap;padding-bottom:0}footer{font-variant-numeric:tabular-nums}input{min-width:0;flex:1;accent-color:#3947aa}#status{padding:10px 12px 0;font-size:13px}#play{width:72px}
@media(max-width:520px){body{font-size:12px}button,select{padding:5px}nav,footer{gap:4px}header{flex-wrap:wrap}}
</style>
<header><b>Window interactions</b><small>Native placement replay · Sample windows</small></header>
<main><article><div class=bar><label></label><span>─　 □　 ×</span></div><section><aside><b>Workspace</b><br>Recent<br>Favorites<br>Archive</aside><div></div></section></article><img alt="Avatar"></main>
<nav></nav><div id=status></div>
<footer><button id=play>Pause</button><input type=range aria-label="Timeline" min=0 value=0><output></output><select aria-label="Playback speed"><option value=".5">½×</option><option selected value="1">1×</option><option value="2">2×</option><option value="4">4×</option></select></footer>
<script>
const frames=${data}, $=s=>document.querySelector(s), app=$('article'), avatar=$('img'), slider=$('input');
let index=0, chapter=-1, playing=!matchMedia('(prefers-reduced-motion: reduce)').matches, last=performance.now(), carry=0;
const labels=['Beside','Move aside','Maximize','Restore','Peek'];
const buttons=labels.map((label,c)=>{
 const button=document.createElement('button');button.textContent=label;
 const start=frames.findIndex(f=>f.chapter===c);
 const action=frames.findIndex(f=>f.chapter===c&&(f.motion.kind==='away'||f.wave));
 button.onclick=()=>{play(true);draw(Math.max(start,action-12))};
 $('nav').append(button);return button;
});
slider.max=frames.length-1;
function draw(i){
 index=i;slider.value=i;
 const f=frames[i],c=f.chapter;
 if(chapter!==c){
  chapter=c;
  buttons.forEach((b,j)=>b.setAttribute('aria-pressed',j===c));
  const [x,y,w,h]=f.rect;
  Object.assign(app.style,{left:x/19.2+'%',top:y/10.32+'%',width:w/19.2+'%',height:h/10.32+'%'});
  const mail=c===1||c===2;
  $('label').textContent=mail?'Mail':'Notes';
  $('section>div').innerHTML=mail?'<h2>Inbox</h2><p>Design team　 ·　 Weekly review</p><hr><p>Studio　 ·　 New color samples</p><hr><p>Travel　 ·　 Your itinerary</p>':'<h2>Weekend plans</h2><div class=banner></div><p>Saturday　 /　 Coastal walk<br>Sunday　 /　 Botanical garden</p>';
 }
 avatar.src=f.image;
 Object.assign(avatar.style,{left:f.x/19.2+'%',top:f.y/10.32+'%',zIndex:f.behind?0:2});app.style.zIndex=1;
 $('output').textContent=(i/15).toFixed(1)+' s';
 $('#status').textContent=['Open space beside Notes','Mail takes the right side','Mail fills the screen','Notes returns on the left','Hide behind Notes'][c]+'  ·  '+Math.round(f.near*100)+'% nearness  ·  '+(f.behind?'Behind window':f.wave?'Waving':f.motion.kind==='away'?'Moving':'In front');
}
function play(on){playing=on;carry=0;last=performance.now();$('#play').textContent=on?'Pause':'Play'}
slider.oninput=()=>{play(false);draw(+slider.value)};
$('#play').onclick=()=>play(!playing);
function tick(now){
 if(playing){
  carry+=Math.min(150,now-last)*.015*Number($('select').value);
  if(carry>=1){draw((index+Math.floor(carry))%frames.length);carry%=1}
 }
 last=now;requestAnimationFrame(tick);
}
draw(0);play(playing);requestAnimationFrame(tick);
</script>`;
}
