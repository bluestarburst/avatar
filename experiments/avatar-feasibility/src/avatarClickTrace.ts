/** Opt-in, bounded, in-memory QA trace. Never records prompts, replies or account data. */
type Value=string|number|boolean|null;
export type AvatarClickTraceRecord={sequence:number;at:number;event:string;fields:Record<string,Value>};
type Trace={version:1;enabled:boolean;timeOrigin:number;sequence:number;records:AvatarClickTraceRecord[]};
type TraceWindow=Window&{__assistantAvatarClickTrace?:Trace};
let serial=0;
export function avatarClickTraceSerial(){return ++serial;}
/** Core-owned QA bootstrap may enable before mounting; production is disabled by default. */
export function enableAvatarClickTrace(view:Window){
  const trace:Trace={version:1,enabled:true,timeOrigin:view.performance.timeOrigin,sequence:0,records:[]};
  (view as TraceWindow).__assistantAvatarClickTrace=trace;return trace;
}
export function recordAvatarClickTrace(view:Window|null,event:string,fields:Record<string,Value>){
  const trace=(view as TraceWindow|null)?.__assistantAvatarClickTrace;
  if(!trace?.enabled)return;
  trace.records.push({sequence:++trace.sequence,at:view!.performance.now(),event,fields});
  if(trace.records.length>256)trace.records.splice(0,trace.records.length-256);
}
export function readAvatarClickTrace(view:Window){
  const trace=(view as TraceWindow).__assistantAvatarClickTrace;
  return trace?{version:trace.version,timeOrigin:trace.timeOrigin,sequence:trace.sequence,records:trace.records.map(row=>({...row,fields:{...row.fields}}))}:null;
}
