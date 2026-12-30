export function makeViewer(data) {
  const json = JSON.stringify(data).replaceAll('<','\\u003c');
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Avatar motion review</title>
<style>
*{box-sizing:border-box}body{margin:0;color:var(--foreground,#242438);font:14px var(--font-sans,system-ui)}
header,nav,section,footer{display:flex;align-items:center;gap:8px}
header,footer{justify-content:space-between}header{margin-bottom:10px}strong{font-size:16px;text-transform:capitalize}
small,output,footer{font:12px var(--font-mono,monospace);font-variant-numeric:tabular-nums}
figure{margin:0;flex:1;min-width:0;position:relative;background:radial-gradient(ellipse at 50% 45%,#f6f6ff,#d8dfef);border-radius:var(--radius,12px);overflow:hidden}
img{display:block;width:100%;aspect-ratio:6/7;object-fit:contain;max-height:420px}
figcaption{position:absolute;top:9px;left:10px;font-weight:600;font-size:12px;color:#394462}
button,select{border:1px solid var(--border,#bac0cf);background:var(--card,#fff);border-radius:8px;color:inherit;font:inherit;padding:6px 10px;cursor:pointer}
button:hover{background:var(--secondary,#eee)}#play{width:68px}select{margin-left:auto}nav{margin-top:12px;flex-wrap:wrap}
input{width:100%;accent-color:var(--primary,#6554cf);margin:12px 0 4px;cursor:pointer}
footer{gap:0}footer button{padding:4px 0;border:0;background:transparent;font-size:12px;color:inherit;opacity:.65}
footer button[aria-current=true]{font-weight:bold;opacity:1;text-decoration:underline;text-underline-offset:3px}
@media(max-width:420px){nav{gap:4px}button,select{padding:6px}figcaption{font-size:10px;top:4px;left:6px}}
</style>
<header><strong></strong><small></small></header>
<section></section>
<input type="range" min="0" value="0" aria-label="Frame">
<footer></footer>
<nav><button id="play">Pause</button><button id="prev" aria-label="Previous frame">−1</button><button id="next" aria-label="Next frame">+1</button>
<output></output><select aria-label="Speed"><option value=".25">¼×</option><option value=".5">½×</option><option selected value="1">1×</option></select></nav>
<script>
const {before,after,name:motion,fps,seconds,revision,seated,depths,sourceLabel}=${json};
const $=s=>document.querySelector(s), slider=$('input'), play=$('#play'), count=after.length;
const resting=/^(idle|sitting|lying)(-alt)?$/.test(motion);
$('strong').textContent=motion+(seated?' · seated':'');
$('small').textContent=fps+' fps · '+(count/fps).toFixed(2)+' s';
function panel(label,frames){
  const box=document.createElement('figure'),title=document.createElement('figcaption'),img=new Image();
  title.textContent=label;img.alt=motion+' '+label;box.append(title,img);$('section').append(box);
  return i=>{img.src=frames[i]};
}
const views=depths?[panel('Far · 60%',before),panel('Home · 100%',after)]:before?[panel('Before · '+revision,before),panel(sourceLabel??'Working tree',after)]:[panel(sourceLabel??'Working tree',after)];
const points=resting?[['Idle',0]]:[['Idle',0],['Start',.75],['Middle',.75+seconds/2],['Release',.75+seconds],['Settle',count/fps-.25]];
let frame=0,running=!matchMedia('(prefers-reduced-motion: reduce)').matches,last=performance.now(),carry=0;
slider.max=count-1;
const markers=points.map(([label,time])=>{
  const btn=document.createElement('button');btn.textContent=label;btn.onclick=()=>seek(Math.round(time*fps));$('footer').append(btn);return btn;
});
function draw(i){
  frame=(i+count)%count;slider.value=frame;
  views.forEach(show=>show(frame));
  $('output').textContent=(frame/fps).toFixed(2)+'s · '+(frame+1)+'/'+count;
  markers.forEach((b,j)=>b.setAttribute('aria-current',String(frame>=Math.round(points[j][1]*fps)&&(!points[j+1]||frame<Math.round(points[j+1][1]*fps)))));
  play.textContent=running?'Pause':'Play';
}
function seek(i){running=false;carry=0;draw(i)}
slider.oninput=()=>seek(+slider.value);
$('#prev').onclick=()=>seek(frame-1);$('#next').onclick=()=>seek(frame+1);
play.onclick=()=>{running=!running;last=performance.now();draw(frame)};
function loop(now){
  if(running){
    carry+=Math.min(150,now-last)*fps*Number($('select').value)/1000;
    if(carry>=1){draw(frame+Math.floor(carry));carry%=1}
  }
  last=now;requestAnimationFrame(loop);
}
draw(0);requestAnimationFrame(loop);
</script></html>`;
}
