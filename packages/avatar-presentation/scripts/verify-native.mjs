import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { build } from 'vite';

// A real, hidden HWND in the Rust test process. The fixture accepts only a
// gesture name and a clock fraction, never a handle to a user's application.
export async function verifyNative(page,root,kind){
  const compiled=await build({root,configFile:false,envFile:false,logLevel:'error',
    build:{write:false,lib:{entry:join(root,'src/windowGesture.ts'),formats:['iife'],name:'Gesture'}}});
  const proc=spawn('cargo',['test','--lib','renderer_window_fixture','--','--ignored','--nocapture'],{
    cwd:join(root,'native/tauri-plugin-assistant-avatar-overlay'),windowsHide:true,stdio:['pipe','pipe','inherit']
  });
  const exit=new Promise((resolve,reject)=>{proc.once('error',reject);proc.once('close',resolve)});
  const lines=createInterface({input:proc.stdout})[Symbol.asyncIterator]();
  try{
    await page.exposeFunction('nativeFrame',async(kind,t)=>{
      proc.stdin.write(kind+' '+t+'\n');
      for(;;){
        const {value,done}=await lines.next();
        if(done)throw Error('Native window fixture stopped');
        const match=value.match(/RECT (.*)/);
        if(match)return match[1].split(' ').map(Number);
      }
    });
    await page.addScriptTag({content:compiled[0].output.find(f=>f.isEntry).code});
    const result=await page.evaluate(async kind=>{
      const host=document.querySelector('div'),api=window.AvatarReview.mountAvatarRenderer(host);
      if(!await api.loadModel(document.querySelector('input').files[0]))throw Error('model');
      const rect=host.getBoundingClientRect();
      api.setViewport(rect.toJSON());
      await window.nativeFrame(kind,0);let now=1000;
      performance.now=()=>now;
      let x=0,y=0,start=0,goal,held,finished=false,err,frames=0;
      const next=()=>window.tick(now+=1000/30);
      for(let i=0;i<40;i++)next();
      const actor={...api,handContact:side=>{let p=api.handContact(false,side);return p&&{x:p.x+rect.x,y:p.y+rect.y}}};
      const owner={layoutFrame:async(id,advance)=>{
        if(advance&&!start)start=now;
        const u=start?Math.min(1,(now-start)/1250):0;
        const [left,top,width,height]=await window.nativeFrame(kind,u);if(u===0&&!goal)goal=await window.nativeFrame(kind,1).then(async([a,b,w,h])=>{await window.nativeFrame(kind,0);return {a,b,w,h}});
        // As the platform does: her own window moves in the same turn as the part she holds.
        if(held){x+=left-held[0];y+=top-held[1];}
        held=advance?[left,top]:null;
        return {x:left-x,y:top-y,width,height,to:{x:goal.a-x,y:goal.b-y,width:goal.w,height:goal.h},work:{x:-x,y:-y,width:1920,height:1080},done:u===1};
      },moveBy:async(dx,dy)=>{x+=dx;y+=dy}};
      window.Gesture.performLayout(owner,actor,'window-'+kind+'-42',()=>true).then(()=>finished=true,e=>err=String(e));
      while(!finished&&!err&&frames++<240){next();await new Promise(r=>setTimeout(r,8))}
      api.dispose();return {kind,finished,err,frames,start};
    },kind);
    if(!result.finished||!result.start)throw Error(kind+': '+(result.err??'no window motion'));
    return result;
  } finally {
    proc.stdin.end();
    if(await exit!==0)throw Error('Native fixture failed');
  }
}
