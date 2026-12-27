// How a body follows the poses a motion script asks for. Every channel is a
// slightly underdamped spring: the torso leads, limbs trail it and swing a little
// past, and nothing ever starts or stops at once. Measured from Ene and Desktop
// Mate footage: speed peaks midway through a move, and limbs run 0.1-0.25 s behind
// the torso (docs/avatar-living-character.md).

/** Natural frequency in Hz; lower trails further behind. */
export const FOLLOW_HZ={
  hips:2.2,spine:2.2,chest:2,upperChest:2,neck:1.8,head:1.7,leftShoulder:2,rightShoulder:2,
  leftUpperArm:1.7,rightUpperArm:1.7,leftLowerArm:1.4,rightLowerArm:1.4,leftHand:1.2,rightHand:1.2,
  leftUpperLeg:1.6,rightUpperLeg:1.6,leftLowerLeg:1.2,rightLowerLeg:1.2,leftFoot:1,rightFoot:1,
  x:1.3,y:1.3,z:1.2,yaw:1.2,pitch:1.1,roll:1.1,reach:1.5,
};
const DAMPING=.76,LEAD=2.2;
const ROOT=new Set(['x','y','z','yaw','pitch','roll']);

/** Frequency for a channel with `span` seconds to its next key: quick hands keep up, a body never jerks. */
export function followHz(name,span=Infinity){
  const own=FOLLOW_HZ[name]??LEAD,quick=1.3/Math.max(.05,span);
  if(ROOT.has(name))return Math.min(2.6,Math.max(own,quick*own/LEAD));
  // The quicker the work, the less a limb is allowed to trail.
  const close=Math.min(1,Math.max(0,(quick-2.5)/3));
  return Math.min(9,Math.max(own,quick*(own/LEAD+(1-own/LEAD)*close)));
}

export const spring=(x=0)=>({x,v:0});

/** Advance `s` towards `target`; exact for any `dt`, so a slow frame cannot blow it up. */
export function follow(s,target,hz,dt,damping=DAMPING){
  if(!(dt>0))return s.x;
  const w=2*Math.PI*hz,wd=w*Math.sqrt(1-damping*damping),d=s.x-target;
  const k=(s.v+damping*w*d)/wd,decay=Math.exp(-damping*w*dt),c=Math.cos(wd*dt),n=Math.sin(wd*dt);
  s.x=target+decay*(d*c+k*n);
  s.v=decay*((k*wd-damping*w*d)*c-(d*wd+damping*w*k)*n);
  return s.x;
}

const wave=(time,period,phase=0)=>Math.sin(2*Math.PI*time/period-phase);
const held=(v,most)=>Math.max(-most,Math.min(most,v));

/**
 * What a body with nothing under it does by itself: it bobs and rolls slowly, its
 * legs dangle a beat behind, and everything streams back from the way it moves.
 * `moving` is its velocity in body heights a second along its own right, up and front.
 */
export function drifting(time,moving){
  const [x,y,z]=moving.map(v=>held(v,1.6));
  const leg=(phase,period,side)=>({
    [side+'UpperLeg']:[2.6*wave(time,period,phase)+26*z+10*y,0,-20*x],
    [side+'LowerLeg']:[4.6*wave(time,period,phase+.9)+16*Math.abs(z)-14*y+6*Math.abs(x),0,-8*x],
    [side+'Foot']:[3*wave(time,period,phase+1.6)+8*Math.abs(z),0,0],
  });
  return {
    root:{y:.009*wave(time,6.4),roll:.9*wave(time,8.6,1),pitch:.9*wave(time,5.9,2),yaw:1.5*wave(time,11.3)},
    bones:{
      ...leg(0,5.3,'left'),...leg(2.1,4.6,'right'),
      spine:[.8*wave(time,5.9,2.6)-5*z,0,.6*wave(time,8.6,1.6)+4*x],
      chest:[.8*wave(time,5.9,3),.9*wave(time,11.3,.5),.5*wave(time,8.6,2)],
      head:[1.2*wave(time,5.9,3.6),1.8*wave(time,11.3,1.2),1.2*wave(time,8.6,2.6)+5*x],
    },
    // Hands drift with it, in body heights; the left one a little after the right.
    hand:side=>[.003*wave(time,4.8,side==='left'?1.2:0)-.03*x,.006*wave(time,6.4,side==='left'?1.3:.6)-.03*y,-.035*z],
  };
}
