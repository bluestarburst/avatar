export function makeGallery(items,fps,sourceLabel="") {
  const json=JSON.stringify(items).replaceAll('<','\\u003c');
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Avatar motion gallery</title>
<style>
*{box-sizing:border-box}
body{margin:0;color:var(--foreground,#252840);font:14px var(--font-sans,system-ui)}
main{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:16px}
header,nav,label{display:flex;align-items:center;gap:6px}
header{justify-content:space-between;margin-bottom:10px}
strong{font-size:17px;text-transform:capitalize}
small,output{font:12px var(--font-mono,monospace)}
figure{background:#e6eaf6;border-radius:var(--radius,12px);margin:0;position:relative;overflow:hidden}
video{display:block;width:100%;aspect-ratio:6/7;max-height:440px}
button,select{background:var(--card,#fff);border:1px solid var(--border,#d7d9e5);color:inherit;padding:6px 8px;border-radius:8px;font:inherit;cursor:pointer}
button:hover{background:var(--secondary,#eef0f7)}
button[aria-pressed=true]{background:var(--primary,#5745ca);color:var(--primary-foreground,#fff);border-color:transparent}
#list{display:flex;flex-direction:column;gap:10px;overflow-y:auto;max-height:582px;scrollbar-width:thin}
article{display:flex;flex-wrap:wrap;gap:5px}
article button{font-size:13px;text-transform:capitalize;padding:5px 8px}
h3{font-size:12px;font-weight:600;margin:0 0 2px;width:100%;opacity:.78}
#timeline{width:100%;margin:10px 0;accent-color:var(--primary,#5745ca)}
#play{min-width:64px}select{margin-left:auto}
nav{flex-wrap:wrap}
aside{display:flex;align-items:center;justify-content:space-between;margin-top:12px;font-size:12px}
label{cursor:pointer}input{cursor:pointer}output{white-space:nowrap}
@media(max-width:580px){main{grid-template-columns:1fr;gap:14px}video{max-height:310px}#list{gap:8px;max-height:320px}article button{padding:5px 7px}nav{gap:4px}}
</style>
<main>
<section>
<p style="font-size:12px;margin:0 0 8px;opacity:.8"></p>
<header><strong></strong><small></small></header>
<figure><video muted playsinline preload="auto" aria-label="Motion playback"></video></figure>
<input id="timeline" aria-label="Frame" type="range" min="0" value="0">
<nav><button id="play">Play</button><button id="prev" aria-label="Previous frame">−1</button><button id="next" aria-label="Next frame">+1</button>
<select aria-label="Playback speed"><option value=".25">¼×</option><option value=".5">½×</option><option value="1" selected>1×</option></select></nav>
<aside><output></output><label><input id="auto" type="checkbox" checked>Play all</label></aside>
</section>
<div id="list"></div>
</main>
<script type="application/json" id="clips">${json}</script>
<script>
const clips=JSON.parse(document.getElementById('clips').textContent), fps=${fps};
const $=s=>document.querySelector(s),video=$('video'),slider=$('#timeline');
let index=0,frame=0;
$('p').textContent=${JSON.stringify(sourceLabel).replaceAll('<','\\u003c')};
const buttons=[],groups=new Map();
clips.forEach((clip,i)=>{
  if(!groups.has(clip.group)){
    const section=document.createElement('article'),heading=document.createElement('h3');
    heading.textContent=clip.group;section.append(heading);$('#list').append(section);groups.set(clip.group,section);
  }
  const btn=document.createElement('button');
  btn.textContent=clip.name;
  btn.onclick=()=>select(i,true);
  groups.get(clip.group).append(btn);buttons.push(btn);
});
function select(i,play){
  index=i;
  const clip=clips[i];
  $('strong').textContent=clip.name;
  $('small').textContent=(i+1)+' / '+clips.length;
  buttons.forEach((btn,k)=>btn.setAttribute('aria-pressed',String(i===k)));
  const list=$('#list'),btn=buttons[i],box=list.getBoundingClientRect(),button=btn.getBoundingClientRect();
  if(button.top<box.top || button.bottom>box.bottom)list.scrollTop+=button.top-box.top-26;
  slider.max=clip.count-1;
  video.src='data:video/webm;base64,'+clip.video;
  video.muted=true;
  video.playbackRate=Number($('select').value);
  show(0);
  if(play)resume();
}
function resume(){video.play().catch(()=>{$('#play').textContent='Play'})}
function show(i){
  frame=Math.min(i,clips[index].count-1);
  slider.value=frame;
  $('output').textContent=(frame/fps).toFixed(2)+' s · '+(frame+1)+'/'+clips[index].count;
}
function step(i){
  video.pause();
  const n=clips[index].count;
  show((i+n)%n);
  video.currentTime=(frame+.1)/fps;
}
video.onplay=()=>{$('#play').textContent='Pause'};
video.onpause=()=>{$('#play').textContent='Play'};
video.onended=()=>{if($('#auto').checked)select((index+1)%clips.length,true);else{video.currentTime=0;resume()}};
video.onerror=()=>{$('output').textContent='WebM unavailable'};
$('#play').onclick=video.onclick=()=>video.paused?resume():video.pause();
$('#prev').onclick=()=>step(frame-1);$('#next').onclick=()=>step(frame+1);
slider.oninput=()=>step(Number(slider.value));
$('select').onchange=()=>{video.playbackRate=Number($('select').value)};
function update(){if(!video.paused)show(Math.floor(video.currentTime*fps));requestAnimationFrame(update)}
select(0,!matchMedia('(prefers-reduced-motion: reduce)').matches);update();
</script></html>`;
}
