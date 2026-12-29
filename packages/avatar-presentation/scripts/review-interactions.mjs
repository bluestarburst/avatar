export async function captureInteraction(motion){
  const host=document.querySelector('div'),api=window.AvatarReview.mountAvatarRenderer(host);
  if(!await api.loadModel(document.querySelector('input').files[0]))throw Error('Cannot load avatar');
  const rect=host.getBoundingClientRect();
  api.setViewport(rect.toJSON());
  api.setLocomotion({kind:'there',stage:'open',duration:1,progress:1,facing:1,nearness:.82});
  const canvas=host.querySelector('canvas'),small=document.createElement('canvas');
  small.width=270;small.height=315;
  const ctx=small.getContext('2d'),frames=[], fps=24;
  let started=false;
  for(let i=-fps;i<Math.ceil((motion.duration+.6)*fps);i++){
    if(i===0)api.playMotion({motion,seconds:motion.duration});
    const carry=motion.name.startsWith('drive-carry');
    const support=carry?{x:rect.x+38,y:rect.y-18,width:284,height:106}:null;
    api.setErrand({x:rect.x+(carry?179:241),y:rect.y+(carry?87:166),width:2,height:2,window:support});
    window.tick(1000+(i+fps)*1000/fps);
    if(i<0)continue;
    if(host.dataset.motion===motion.name)started=true;
    ctx.clearRect(0,0,270,315);
    ctx.drawImage(canvas,0,0,270,315);
    const contact=api.handContact(motion.name.includes('tap'));
    if(!contact)throw Error('No hand bone');
    frames.push({t:i/fps/motion.duration,...contact,other:carry?api.handContact(false,'right'):undefined,image:small.toDataURL('image/webp',.89)});
  }
  api.dispose();
  if(!started)throw Error('Could not start '+motion.name);
  return frames;
}

export function interactions(lib){
  const library=[...lib.DRIVE_LIBRARY,...lib.ACT_LIBRARY];
  return ['carry','peek','peek-left','peek-right','drag','resize','tap'].flatMap(kind=>[0,1].map(take=>{
    const name=kind.startsWith('peek')?'act-'+kind+(take?'-shy':''):'drive-'+kind+(take?'-skip':'');
    const motion=library.find(m=>m.name===name);
    if(!motion)throw Error('Missing '+name+'. Choose the updated Avatar checkout.');
    return {kind,take,motion};
  }));
}
// Coordinates in a 740 × 380 desktop. The title bar follows a minimum-jerk
// path. During contact, solve the avatar origin from the projected finger.
export function layout(kind,take,{t,x,y,other}){
  function ease(a,b){
    const u=Math.min(1,Math.max(0,(t-a)/(b-a)));
    return u*u*u*(10+u*(6*u-15));
  }
  const move=ease(.42,.755),arc=Math.sin(Math.PI*move);
  const grip=ease(.14,.39)*(1-ease(kind==='tap'?.56:.76,kind==='tap'?.8:.97));
  if(kind==='carry'){
    const scale=.87,w=256,h=111;
    const wx=242+(take?-123:112)*move,wy=41-10*move-(take?27:18)*arc;
    // The palms support a rigid lower edge. Use their midpoint for translation
    // and the slope between them for the small roll of a carried window.
    const span=x-other.x,tilt=Math.atan2(y-other.y,Math.max(1,span))*grip;
    const ax=wx+w/2-scale*(180+((x+other.x)/2-180)*grip);
    const ay=wy+h-scale*(72+((y+other.y)/2-72)*grip);
    return {ax,ay,wx,wy,w,h,cx:wx+w/2,cy:wy+h,tilt,grip:0,behind:false,liked:false};
  }
  if(kind==='peek-left'||kind==='peek-right'){
    const sign=kind==='peek-left'?-1:1,wx=202,wy=31,w=336,h=316;
    const reveal=ease(.04,.36)*(1-ease(.68,1));
    const edge=wx+(sign>0?w:0);
    return {wx,wy,w,h,ax:edge-156.6+sign*(-68+(take?75:69)*reveal),
      ay:24-(take?21:10)*reveal+9*Math.sin(t*Math.PI*2),cx:edge,cy:160,behind:true,grip:0,liked:false};
  }
  const peek=kind==='peek',tap=kind==='tap',resize=kind==='resize';
  let dx=0,dy=0;
  if(kind==='drag'){dx=-146*move;dy=(take?32:-18)*move-(take?18:6)*arc;}
  if(resize){dx=-100*move;dy=-(take?52:28)*move;}
  const wx=(peek?194:321)+dx,wy=(peek?172:resize?159:137)+dy;
  const cx=wx+(resize?5:20),cy=wy+(resize?5:17);
  const scale=.87;
  const ax=peek?188+42*ease(.08,.44)-26*ease(.58,.95):cx-scale*(244+(x-244)*grip);
  const ay=peek?119-94*ease(0,.3)+94*ease(.78,1.08):cy-scale*(168+(y-168)*grip);
  const pulse=tap?ease(.5,.76):0;
  return {ax,ay,wx,wy,cx,cy,w:peek?352:294-(resize?dx:0),h:peek?183:190-(resize?dy:0),
    grip,pulse,liked:tap&&t>=.5,behind:peek};
}

export function interactionViewer(clips){
  const data=JSON.stringify(clips).replaceAll('<','\\u003c');
  return `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width, initial-scale=1">
<style>
*{box-sizing:border-box}body{margin:0;background:#f8f9ff;color:#243152;font:14px system-ui}
nav{font-size:13px}header,nav,footer{display:flex;align-items:center;gap:6px;padding:10px;flex-wrap:wrap}header{justify-content:space-between;padding-bottom:0}
small{color:#606c87}button,select{font:inherit;color:inherit;border:1px solid #d0d7ec;background:white;border-radius:9px;padding:6px 9px;cursor:pointer}
button[aria-pressed=true],#play{background:#4644a6;border-color:#4644a6;color:white}
#takes{display:flex;gap:4px;margin-left:auto}
main{aspect-ratio:740/380;position:relative;overflow:hidden;background:radial-gradient(ellipse at 78% 82%,#ffd9c9,transparent 61%),linear-gradient(135deg,#aac8ef,#d9d5f9);container-type:inline-size}
article,img,#ring{position:absolute}
article{box-shadow:0 1.8cqw 4cqw #3c46763b,0 0 0 1px #ffffffa8;background:white;border-radius:1.5cqw;overflow:hidden;z-index:1;font-size:1.9cqw}
.bar{height:4.6cqw;background:#f6f7fe;display:flex;align-items:center;gap:1.4cqw;padding:0 1.3cqw;font-weight:600}
#heart{color:#8588ac;font-size:2.7cqw;width:2.7cqw;text-align:center}.bar span{margin-left:auto;font-weight:400}
section{margin:1.5cqw;height:calc(100% - 12cqw);overflow:hidden;position:relative;border-radius:1cqw;background:linear-gradient(#85b6ed,#ffeaca)}
section:before,section:after{content:'';position:absolute;inset:0;background:#7192a5;clip-path:polygon(0 80%,23% 35%,58% 84%,82% 41%,100% 67%,100% 100%,0 100%)}
section:after{background:#3e6379;clip-path:polygon(0 61%,25% 76%,53% 58%,85% 83%,100% 65%,100% 100%,0 100%)}
i{position:absolute;background:#ffebbc;left:60%;top:18%;width:5cqw;height:5cqw;border-radius:50%}
p{margin:0 1.6cqw;color:#566586;font-size:1.7cqw}img{width:42.3243%;pointer-events:none}
#ring{border:2px solid white;border-radius:50%;transform:translate(-50%,-50%);z-index:4;box-shadow:0 0 8px #f270b0}
footer{font-variant-numeric:tabular-nums}#play{width:72px}input{min-width:40px;flex:1;accent-color:#4644a6}
@media(max-width:620px){body{font-size:12px}button,select{padding:5px 8px}#takes{margin:0}nav{gap:4px}}
</style>
<header><b>Carry &amp; peek</b><small>Hand IK · Sample window</small></header>
<nav><div id=takes></div></nav>
<main><article><div class=bar><b id=heart>♡</b>Photos<span>−　□　×</span></div><section><i></i></section><p>Evening hills　 ·　 1 of 12</p></article><img alt="Avatar"><div id=ring></div></main>
<footer><button id=play>Pause</button><input aria-label="Frame" type=range value=0 min=0><output></output><select aria-label="Speed"><option value=".25">¼×</option><option value=".5">½×</option><option selected value="1">1×</option></select></footer>
<script>
const clips=${data}, layout=${layout.toString()}, $=s=>document.querySelector(s);
const slider=$('input'), img=$('img'), app=$('article'), ring=$('#ring');
let current=0,index=0,playing=!matchMedia('(prefers-reduced-motion: reduce)').matches,carry=0,last=performance.now();
const controls=[];
function button(label,parent,choose,active){
 const b=document.createElement('button');b.textContent=label;parent.insertBefore(b,parent===$('nav')?$('#takes'):null);
 b.onclick=()=>{current=choose();draw(0);play(true)};controls.push(()=>b.setAttribute('aria-pressed',active()));
}
['Carry','Peek ↑','Peek ←','Peek →','Drag','Resize','Click'].forEach((name,i)=>button(name,$('nav'),()=>2*i+current%2,()=>Math.floor(current/2)===i));
['Gentle','Playful'].forEach((name,i)=>button(name,$('#takes'),()=>current-current%2+i,()=>current%2===i));
function draw(i){
 const {kind,take,frames}=clips[current],f=frames[i],s=layout(kind,take,f);
 index=i;slider.max=frames.length-1;slider.value=i;controls.forEach(fn=>fn());
 const place=(el,x,y)=>{el.style.left=x/7.4+'%';el.style.top=y/3.8+'%'};
 $('section').style.height=kind==='carry'?'6cqw':''; $('section').style.margin=kind==='carry'?'.6cqw 1.5cqw':'';
 app.style.transformOrigin='50% 100%';app.style.transform='rotate('+(s.tilt||0)+'rad)';
 place(app,s.wx,s.wy);app.style.width=s.w/7.4+'%';app.style.height=s.h/3.8+'%';
 place(img,s.ax,s.ay);img.src=f.image;img.style.zIndex=s.behind?0:2;
 $('#heart').textContent=kind==='tap'?(s.liked?'♥':'♡'):'⠿';$('#heart').style.color=s.liked?'#df4372':'';
 place(ring,s.cx,s.cy);ring.style.width=ring.style.height=(kind==='tap'?2+8*s.pulse:2.3)+'cqw';
 ring.style.opacity=s.behind?0:kind==='tap'?(s.liked?1-s.pulse:0):s.grip*.75;
 $('output').textContent=(i/24).toFixed(2)+' s';
}
function play(on){playing=on;last=performance.now();carry=0;$('#play').textContent=on?'Pause':'Play'}
$('#play').onclick=()=>play(!playing);slider.oninput=()=>{play(false);draw(+slider.value)};
function tick(now){
 if(playing){
  carry+=Math.min(150,now-last)*.024*Number($('select').value);
  if(carry>=1){const next=index+Math.floor(carry);if(next>=clips[current].frames.length){current=(current+1)%clips.length;draw(0)}else draw(next);carry%=1}
 }
 last=now;requestAnimationFrame(tick);
}
draw(0);play(playing);requestAnimationFrame(tick);
</script>`;
}
