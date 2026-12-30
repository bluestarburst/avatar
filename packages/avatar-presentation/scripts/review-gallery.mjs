import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {makeGallery} from './review-gallery-viewer.mjs';

const airNames=new Set(['cloud','cloud-laugh','belly','wiggle','drift','swim','cheer','swoop','peer','come-close','go-far','tour','hide','scold','levitate']);
// Motions the renderer plays itself, outside the public motion library.
export function internalMotions(lib){
  return [...lib.TRAVEL_LIBRARY,...lib.ACT_LIBRARY,...lib.DRIVE_LIBRARY,...lib.OWN_TIME_LIBRARY,lib.FLOATING,lib.CARRIED,lib.SINKING];
}
export function catalogue(motions,internal,flight=false){
  const group=name=>name.startsWith('drive-')?'Computer use':
    name.startsWith('act-')||['come-close','go-far','tour','hide','scold','peek','hang','pull'].includes(name)?'Depth':
    name.startsWith('travel-')||['floating','carried','sinking'].includes(name)?'Flight':
    airNames.has(name)?'In the air':
    ['think','read','write','type','talk','story','investigate','tinker','caught'].includes(name)?'Activity':'Gestures';
  const clips=[
    ...[...internal,...motions].map(m=>({input:m.name,group:group(m.name),seconds:m.duration,script:m})),
    ...['float','fall','thrown'].map(input=>({input,group:'Movement',travel:true,seconds:input==='float'?3:1.2})),
    ...['idle','sitting','lying'].flatMap((slot,i)=>[false,true].map(alt=>({
      group:'Rest',input:'idle',name:slot+(alt?' alternate':''),slot,placement:[0,1,3][i],
      filename:alt?slot+'-alt.'+(i?'json':'fbx'):undefined,seconds:4
    }))),
    {group:'Reactions',input:'greeting',wave:true,seconds:4},
    {group:'Reactions',input:'poke',touch:true,seconds:1},
    {group:'Reactions',input:'pat',touch:true,seconds:2},
    {group:'Reactions',input:'pester',touch:true,seconds:2},
    {group:'Reactions',input:'seated wave',wave:true,placement:1,seconds:4},
    {group:'Reactions',input:'lying wave',wave:true,placement:3,seconds:4}
  ];
  const order=['Flight','Depth','In the air','Rest','Movement','Activity','Gestures','Reactions','Computer use'];
  return clips.filter(c=>!flight || order.indexOf(c.group)<5)
    .sort((a,b)=>order.indexOf(a.group)-order.indexOf(b.group));
}

export async function gallery({root,output,fps,motions,internal,sourceLabel,flight,capture}){
  const clips=catalogue(motions,internal,flight);
  await mkdir(dirname(output),{recursive:true});
  const temp=await mkdtemp(join(tmpdir(),'avatar-gallery-'));
  try{
    const items=[];
    for(const clip of clips){
      const name=clip.name??clip.input;
      console.log(items.length+1,'/',clips.length,name);
      if(clip.filename) clip.alternate='data:application/octet-stream;base64,'+(await readFile(join(root,'src/assets/mate',clip.filename))).toString('base64');
      const frames=await capture(clip);
      const target=join(temp,'motion.webm');
      execFileSync('ffmpeg',['-loglevel','error','-y','-f','mjpeg','-framerate',String(fps),'-i','pipe:0','-an','-pix_fmt','yuv420p','-c:v','libvpx-vp9','-threads','4','-row-mt','1','-speed','5','-crf','32','-b:v','0','-g','24',target],{
        input:Buffer.concat(frames.map(frame=>Buffer.from(frame.split(',')[1],'base64'))),windowsHide:true
      });
      items.push({name,group:clip.group,count:frames.length,video:(await readFile(target)).toString('base64')});
    }
    await writeFile(output,makeGallery(items,fps,sourceLabel));
    console.log(output);
  }finally{await rm(temp,{recursive:true,force:true});}
}
