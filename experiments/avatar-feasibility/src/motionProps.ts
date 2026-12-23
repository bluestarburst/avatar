import * as THREE from 'three';

/** Where a prop goes this frame, in world space. */
export interface PropFrame {
  left: THREE.Vector3; right: THREE.Vector3;
  leftForearm: THREE.Vector3; rightForearm: THREE.Vector3;
  head: THREE.Vector3; chest: THREE.Vector3; hips: THREE.Vector3;
  up: THREE.Vector3; forward: THREE.Vector3; side: THREE.Vector3;
  height: number; time: number;
}
export interface MotionProp { object: THREE.Object3D; place(frame: PropFrame, hand: string, scale: number): void; dispose(): void }

const toon=(color:number,extra:Partial<THREE.MeshStandardMaterialParameters>={})=>new THREE.MeshStandardMaterial({color,roughness:.65,metalness:0,...extra});
const box=(w:number,h:number,d:number,material:THREE.Material)=>new THREE.Mesh(new THREE.BoxGeometry(w,h,d),material);
const cylinder=(r:number,h:number,material:THREE.Material,segments=16)=>new THREE.Mesh(new THREE.CylinderGeometry(r,r,h,segments),material);
const look=new THREE.Matrix4(),q=new THREE.Quaternion(),v=new THREE.Vector3(),w=new THREE.Vector3();

/** Orient `object` so its +Z faces `towards` and its +Y follows `up`. */
function face(object:THREE.Object3D,position:THREE.Vector3,towards:THREE.Vector3,up:THREE.Vector3){
  look.lookAt(towards,position,up);object.quaternion.setFromRotationMatrix(look);object.position.copy(position);
}
/** Orient `object` so its +Y runs along `axis`. */
function along(object:THREE.Object3D,position:THREE.Vector3,axis:THREE.Vector3){
  q.setFromUnitVectors(new THREE.Vector3(0,1,0),v.copy(axis).normalize());object.quaternion.copy(q);object.position.copy(position);
}
function handOf(frame:PropFrame,hand:string){return hand==='left'?frame.left:frame.right;}
function forearmOf(frame:PropFrame,hand:string){return hand==='left'?frame.leftForearm:frame.rightForearm;}

function symbolTexture(text:string,color:string){
  const canvas=document.createElement('canvas');canvas.width=canvas.height=128;
  const context=canvas.getContext('2d');
  if(context){
    context.font='bold 92px system-ui, "Segoe UI Emoji", "Apple Color Emoji", sans-serif';context.textAlign='center';context.textBaseline='middle';
    context.lineWidth=10;context.strokeStyle='rgba(255,255,255,.95)';context.strokeText(text,64,70);
    context.fillStyle=color;context.fillText(text,64,70);
  }
  const texture=new THREE.CanvasTexture(canvas);texture.colorSpace=THREE.SRGBColorSpace;return texture;
}

/** Build a prop; sizes are in body heights `h` (model units). The caller scales
 * the group by the avatar's display scale; positions are world space. */
export function createMotionProp(kind:string,h:number,options:{color:string|null;text:string}):MotionProp{
  const group=new THREE.Group();
  const disposables:Array<{dispose():void}>=[];
  const track=<T extends {dispose():void}>(value:T)=>{disposables.push(value);return value;};
  const tint=(fallback:number)=>options.color?new THREE.Color(options.color).getHex():fallback;
  let place:MotionProp['place'];
  switch(kind){
    case 'book':{
      const cover=track(toon(tint(0x7a4a8c))),paper=track(toon(0xfaf6ec));
      for(const side of [-1,1]){
        const leaf=new THREE.Group();leaf.rotation.y=-side*.38;
        const board=box(.108*h,.146*h,.006*h,cover);board.position.x=side*.054*h;
        const pages=box(.102*h,.136*h,.012*h,paper);pages.position.set(side*.052*h,0,.009*h);
        const band=box(.082*h,.005*h,.001*h,track(toon(0xeac68b)));
        band.position.set(side*.054*h,.047*h,-.0035*h);track(band.geometry);
        leaf.add(board,pages,band);group.add(leaf);
        track(board.geometry);track(pages.geometry);
      }
      place=(frame,hand)=>{
        const at=hand==='both'?v.copy(frame.left).add(frame.right).multiplyScalar(.5):v.copy(handOf(frame,hand));
        at.addScaledVector(frame.up,.032*frame.height).addScaledVector(frame.forward,.045*frame.height);
        face(group,at.clone(),w.copy(at).sub(frame.forward).addScaledVector(frame.up,.52),frame.up);
      };
      break;
    }
    case 'notepad':{
      const pad=box(.146*h,.17*h,.008*h,track(toon(0xfffbe8,{emissive:0x514935}))),top=box(.15*h,.023*h,.014*h,track(toon(tint(0xd9534f))));
      top.position.y=.08*h;group.add(pad,top);track(pad.geometry);track(top.geometry);
      for(let i=0;i<5;i++){const line=box(.112*h,.003*h,.002*h,track(toon(0x9db7d5)));line.position.set(0,.045*h-i*.023*h,.0045*h);group.add(line);track(line.geometry);}
      place=(frame,hand)=>{
        const at=v.copy(handOf(frame,hand)).addScaledVector(frame.side,(hand==='left'?-1:1)*.059*frame.height).addScaledVector(frame.up,.02*frame.height);
        face(group,at.clone(),w.copy(at).add(frame.forward).addScaledVector(frame.up,-.95),frame.up);
      };
      break;
    }
    case 'pen':case 'wand':{
      const shaft=cylinder(.006*h,.119*h,track(toon(kind==='wand'?0x3b2a1a:tint(0x1968de))));
      const tip=new THREE.Mesh(kind==='wand'?new THREE.OctahedronGeometry(.012*h):new THREE.ConeGeometry(.006*h,.018*h,12),track(toon(kind==='wand'?0xffd84d:0x222222,kind==='wand'?{emissive:0xffc400,emissiveIntensity:.8}:{})));
      tip.position.y=.068*h;group.add(shaft,tip);track(shaft.geometry);track(tip.geometry);
      place=(frame,hand)=>{
        const axis=kind==='pen'?v.copy(frame.side).multiplyScalar(hand==='right'?1:-1).addScaledVector(frame.up,-1).addScaledVector(frame.forward,.5):v.copy(handOf(frame,hand)).sub(forearmOf(frame,hand)).normalize().addScaledVector(frame.up,-.6).addScaledVector(frame.forward,.4);
        along(group,w.copy(handOf(frame,hand)).addScaledVector(axis.clone().normalize(),(kind==='pen'?-.013:.02)*frame.height),axis);
        if(kind==='wand')tip.rotation.y=frame.time*3;
      };
      break;
    }
    case 'mug':{
      const body=cylinder(.032*h,.059*h,track(toon(tint(0xf2f2f2)))),tea=cylinder(.03*h,.002*h,track(toon(0x9b5a2a)));tea.position.y=.029*h;
      const handle=new THREE.Mesh(new THREE.TorusGeometry(.021*h,.005*h,8,20),body.material);handle.position.x=.04*h;
      group.add(body,tea,handle);track(body.geometry);track(tea.geometry);track(handle.geometry);
      place=(frame,hand)=>{
        const at=v.copy(handOf(frame,hand)).addScaledVector(frame.forward,.02*frame.height).addScaledVector(frame.up,.008*frame.height);
        face(group,at.clone(),w.copy(at).addScaledVector(frame.forward,hand==='right'?-1:1),frame.up);
      };
      break;
    }
    case 'magnifier':{
      const ring=new THREE.Mesh(new THREE.TorusGeometry(.045*h,.007*h,12,40),track(toon(0xcf8d36)));
      const glass=new THREE.Mesh(new THREE.CircleGeometry(.044*h,40),track(new THREE.MeshStandardMaterial({color:0xbfe7ff,transparent:true,opacity:.23,depthWrite:false,roughness:.1})));
      const handle=cylinder(.009*h,.082*h,track(toon(0x5a3d1e)));handle.position.y=-.084*h;
      const lens=new THREE.Group();lens.add(ring,glass);group.add(lens,handle);
      track(ring.geometry);track(glass.geometry);track(handle.geometry);
      place=(frame,hand)=>{
        const at=v.copy(handOf(frame,hand)).addScaledVector(frame.up,.097*frame.height);
        face(group,at.clone(),w.copy(at).addScaledVector(frame.forward,1),frame.up);
      };
      break;
    }
    case 'phone':{
      const body=box(.061*h,.112*h,.009*h,track(toon(tint(0x47b5c3)))),screen=box(.055*h,.102*h,.002*h,track(toon(0x6fc3ff,{emissive:0x3a8fd6,emissiveIntensity:.6})));
      const camera=cylinder(.008*h,.003*h,track(toon(0x192439)));
      camera.rotation.x=Math.PI/2;camera.position.set(.016*h,.041*h,-.005*h);
      screen.position.z=.005*h;group.add(body,screen,camera);track(body.geometry);track(screen.geometry);track(camera.geometry);
      place=(frame,hand)=>{
        const at=v.copy(handOf(frame,hand)).addScaledVector(frame.up,.025*frame.height);
        face(group,at.clone(),frame.head,frame.up);
      };
      break;
    }
    case 'laptop':{
      const shell=track(toon(tint(0xb8bcc6))),base=box(.224*h,.01*h,.14*h,shell),lid=box(.224*h,.136*h,.008*h,shell);
      const screen=box(.207*h,.122*h,.002*h,track(toon(0x23304a,{emissive:0x2a5ea8,emissiveIntensity:.55})));
      lid.position.set(0,.066*h,.084*h);lid.rotation.x=.25;screen.position.set(0,.066*h,.079*h);screen.rotation.x=.25;
      const badge=new THREE.Mesh(new THREE.OctahedronGeometry(.018*h),track(toon(0xf2f7ff,{emissive:0x6377a3})));
      badge.scale.z=.18;badge.position.set(0,.066*h,.09*h);badge.rotation.x=.25;track(badge.geometry);
      group.add(base,lid,screen,badge);track(base.geometry);track(lid.geometry);track(screen.geometry);
      place=frame=>{
        const at=v.copy(frame.left).add(frame.right).multiplyScalar(.5).addScaledVector(frame.up,-.026*frame.height).addScaledVector(frame.forward,.04*frame.height);
        face(group,at.clone(),w.copy(at).add(frame.forward),frame.up);
      };
      break;
    }
    // Made of light: she draws it in the air when she needs one.
    case 'keyboard':{
      const glow=tint(0x46dcff),pane=track(new THREE.MeshBasicMaterial({color:0x0b2a48,transparent:true,opacity:.55,depthWrite:false,side:THREE.DoubleSide}));
      const key=track(new THREE.MeshBasicMaterial({color:glow,transparent:true,opacity:.92})),lit=track(new THREE.MeshBasicMaterial({color:0xffd84a}));
      const plate=box(.29*h,.004*h,.115*h,pane);group.add(plate);track(plate.geometry);
      const cap=track(new THREE.BoxGeometry(.0225*h,.006*h,.0225*h)),caps:THREE.Mesh[]=[];
      for(let row=0;row<4;row++)for(let i=0;i<10;i++){
        if(row===3&&i>2&&i<7)continue;
        const mesh=new THREE.Mesh(cap,key);mesh.position.set((i-4.5)*.0272*h+(row%2?.004:-.004)*h,.004*h,(row-1.5)*.0265*h);caps.push(mesh);group.add(mesh);
      }
      const bar=box(.102*h,.006*h,.0225*h,key);bar.position.set(0,.004*h,.04*h);group.add(bar);track(bar.geometry);
      for(const [x,z,wide,deep] of [[0,-.06,.3,.004],[0,.06,.3,.004],[-.148,0,.004,.12],[.148,0,.004,.12]]){const edge=box(wide*h,.005*h,deep*h,key);edge.position.set(x*h,0,z*h);group.add(edge);track(edge.geometry);}
      place=frame=>{
        const at=v.copy(frame.left).add(frame.right).multiplyScalar(.5).addScaledVector(frame.up,-.034*frame.height).addScaledVector(frame.forward,.05*frame.height);
        // Tipped up so the keys read from the front.
        face(group,at.clone(),w.copy(at).add(frame.forward).addScaledVector(frame.up,-1.15),frame.up);
        const beat=Math.floor(frame.time*13);
        caps.forEach((mesh,i)=>{const down=(i*7+beat*11)%37<2;mesh.material=down?lit:key;mesh.position.y=(down?.001:.004)*h;});
      };
      break;
    }
    case 'parcel':{
      const kraft=track(toon(tint(0xe6a261))),tape=track(toon(0xfce3a9)),ink=track(toon(0x513523));
      const carton=box(.185*h,.126*h,.12*h,kraft);
      const seal=box(.031*h,.128*h,.122*h,tape);
      const label=box(.055*h,.034*h,.002*h,track(toon(0xfff8e7)));
      label.position.set(.052*h,.019*h,.061*h);
      group.add(carton,seal,label);
      for(const part of [carton,seal,label])track(part.geometry);
      for(let i=0;i<6;i++){
        const bar=box((i%2?.003:.005)*h,.016*h,.002*h,ink);
        bar.position.set((.032+i*.008)*h,.019*h,.063*h);
        group.add(bar);track(bar.geometry);
      }
      place=frame=>{
        const at=v.copy(frame.left).add(frame.right).multiplyScalar(.5).addScaledVector(frame.forward,.037*frame.height);
        face(group,at,w.copy(at).add(frame.forward),frame.up);
      };
      break;
    }
    case 'dumbbell':{
      const metal=track(toon(tint(0x444a55),{metalness:.4})),bar=cylinder(.004*h,.06*h,metal);
      for(const side of [-1,1]){const weight=cylinder(.014*h,.014*h,metal);weight.position.y=side*.03*h;group.add(weight);track(weight.geometry);}
      group.add(bar);track(bar.geometry);
      place=(frame,hand)=>along(group,handOf(frame,hand).clone(),frame.side);
      break;
    }
    case 'lightbulb':{
      const bulb=new THREE.Mesh(new THREE.SphereGeometry(.025*h,18,14),track(toon(0xfff3a0,{emissive:0xffd23f,emissiveIntensity:1.2})));
      const cap=cylinder(.011*h,.014*h,track(toon(0x9a9a9a)));cap.position.y=-.028*h;group.add(bulb,cap);track(bulb.geometry);track(cap.geometry);
      place=frame=>{group.position.copy(frame.head).addScaledVector(frame.up,(.17+.01*Math.sin(frame.time*3))*frame.height);group.quaternion.identity();};
      break;
    }
    case 'sparkles':{
      const texture=track(symbolTexture('✦',options.color??'#ffd23f'));
      const sprites=Array.from({length:5},()=>{const sprite=new THREE.Sprite(track(new THREE.SpriteMaterial({map:texture,transparent:true,depthWrite:false})));group.add(sprite);return sprite;});
      place=(frame,hand)=>{
        const centre=hand==='both'?v.copy(frame.hips).addScaledVector(frame.up,-.42*frame.height):hand==='head'?v.copy(frame.head).addScaledVector(frame.up,.1*frame.height):v.copy(handOf(frame,hand));
        group.position.copy(centre);group.quaternion.identity();
        const radius=(hand==='both'?.15:.085)*h;
        sprites.forEach((sprite,i)=>{const a=frame.time*(1.6+i*.15)+i*1.26;sprite.position.set(Math.cos(a)*radius,Math.sin(a*1.3)*radius*.5+(i%2)*.02*h,Math.sin(a)*radius);const s=(.053+.018*Math.sin(frame.time*6+i))*h;sprite.scale.set(s,s,s);});
      };
      break;
    }
    default:{ // symbol
      const sprite=new THREE.Sprite(track(new THREE.SpriteMaterial({map:track(symbolTexture(options.text,options.color??'#4b5563')),transparent:true,depthWrite:false})));
      group.add(sprite);
      place=frame=>{
        const rise=(frame.time*.35)%1;
        group.position.copy(frame.head).addScaledVector(frame.up,(.14+.05*rise)*frame.height).addScaledVector(frame.side,-.145*frame.height);
        group.quaternion.identity();const s=.105*h*(1-.3*rise);sprite.scale.set(s,s,s);(sprite.material as THREE.SpriteMaterial).opacity=1-rise*.6;
      };
    }
  }
  return {
    object:group,
    place(frame,hand,scale){place(frame,hand,scale);group.scale.setScalar(Math.max(1e-3,scale));group.visible=scale>.01;},
    dispose(){group.removeFromParent();for(const item of disposables)item.dispose();},
  };
}
