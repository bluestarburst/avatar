import { clipHitRegions } from './hitRegions.mjs';
export type OverlayInvoke = <T>(command: string, arguments_?: Record<string, unknown>) => Promise<T>;
export interface NativeGuidanceState {schemaVersion:1;ownerEpoch:string;status:string;markerDrawn:boolean;runID?:string;commandID?:string;targetID?:string;instruction?:string;point?:{x:number;y:number}}
export interface NativeDesktopControl {schemaVersion:1;supported:boolean;holder?:'agent'|'human';owned?:boolean;epoch?:number}
export interface NativeGuidanceGoal {schemaVersion:1;supported:boolean;goalID?:string;status?:'ok'|'busy'|'unavailable'|'unsupported'|'foreign';state?:'none'|'active'|'paused'|'stopped'|'completed'|'blocked';reason?:string}
export interface OverlaySupport { supported: boolean; nonactivating: boolean; /** Windows: the native owner tracks the pointer and moves the window itself. */ nativeDrag?: boolean; reason?: string }
export interface SettingsMenuItem {id:string;label:string;enabled:boolean;checked?:boolean;items?:SettingsMenuItem[]}
/** One shared, serialized lease boundary for local window effects only. */
export function createNativeOverlay(invoke: OverlayInvoke) {
  const command = (name: string) => `plugin:assistant-avatar-overlay|${name}`;
  let queue: Promise<unknown> = Promise.resolve();
  let users = 0;
  let attachment: Promise<OverlaySupport>;
  function perform<T>(job: () => Promise<T>): Promise<T> {
    const result = queue.then(job); queue = result.catch(() => undefined); return result;
  }
  return {
    readSelectedAnimation:(kind:import('./retarget.js').TraySlot)=>perform(()=>invoke<ArrayBuffer>(command('read_selected_animation'),{kind})),
    readSelectedModel: () => perform(() => invoke<ArrayBuffer>(command('read_selected_model'))),
    async acquire() {
      if (users++ === 0) attachment = perform(async () => {
        try { return await invoke<OverlaySupport>(command('attach')); }
        catch { return { supported: false, nonactivating: false, reason: 'Native overlay unavailable; use normal window positioning.' }; }
      });
      const support = await attachment!;
      let released = false;
      return {
        ...support,
        setRegions(rectangles: Array<{x:number;y:number;width:number;height:number}>, viewport: {width:number;height:number}) {
          if (released || !support.supported) return Promise.reject(new Error('Overlay lease is inactive.'));
          return perform(() => invoke<void>(command('set_regions'), { regions: clipHitRegions(rectangles, viewport), viewport }));
        },
        resize(viewport: {width:number;height:number}) {
          if (released || !support.supported) return Promise.reject(new Error('Overlay lease is inactive.'));
          if (![viewport.width,viewport.height].every(value=>Number.isFinite(value)&&value>0&&value<=16384)) return Promise.reject(new Error('Invalid overlay dimensions.'));
          return perform(() => invoke<void>(command('resize'), {viewport}));
        },
        settingsMenu() {
          if (released || !support.supported) return Promise.reject(new Error('Overlay lease is inactive.'));
          return perform(() => invoke<SettingsMenuItem[]>(command('settings_menu')));
        },
        layoutFrame(id:string,advance:boolean) {
          if(released || !support.supported)return Promise.reject(new Error('Overlay lease is inactive.'));
          return perform(()=>invoke<import('./windowGesture.js').LayoutFrame>(command('settings_action'),{id:(advance?'advance-':'track-')+id}));
        },
        /** Begin something with a window. Native code picks it, or says why not. */
        async windowAct(kind:import('./windowGesture.js').WindowKind,forFun:boolean) {
          if(released || !support.supported)throw new Error('Overlay lease is inactive.');
          const begun=await perform(()=>invoke<{id:string}>(command('settings_action'),{id:'window-'+kind+(forFun?'-fun':'')}));
          return begun.id;
        },
        settingsAction(id:string) {
          if (released || !support.supported) return Promise.reject(new Error('Overlay lease is inactive.'));
          return perform(() => invoke<null>(command('settings_action'),{id}));
        },
        stopGuidance(runID:string,ownerEpoch:string) {
          if (released || !support.supported) return Promise.reject(new Error('Overlay lease is inactive.'));
          if (![runID,ownerEpoch].every(value=>value.length>0&&value.length<=128&&!/[\x00-\x1f]/.test(value))) return Promise.reject(new Error('Invalid guidance identity.'));
          // Cancellation uses the existing Hermes owner and must not block
          // geometry/retirement observations behind a pending control RPC.
          return (async()=>{
            const result=await invoke<{schemaVersion:1;runID:string;status:string}>(command('stop_guidance'),{runId:runID,ownerEpoch});
            if(result.schemaVersion!==1||result.runID!==runID||result.status!=='cancellation_requested')throw new Error('Guidance cancellation was not acknowledged.');
            return result;
          })();
        },
        guidanceGoal(operation:'read'|'select'|'pause'|'resume'|'stop',identity?:{runID:string;ownerEpoch:string}|{goalID:string}) {
          if(released||!support.supported)return Promise.reject(new Error('Overlay lease is inactive.'));
          const valid=(value:string)=>typeof value==='string'&&value.length>0&&value.length<=128&&!/[\x00-\x1f]/.test(value);
          if(operation==='read'?Boolean(identity):operation==='select'? !identity||!('runID'in identity)||!valid(identity.runID)||!valid(identity.ownerEpoch):!identity||!('goalID'in identity)||!valid(identity.goalID))return Promise.reject(new Error('Invalid goal control identity.'));
          return (async()=>{
            const result=await invoke<NativeGuidanceGoal>(command('guidance_goal'),{operation,...(identity&&'runID'in identity?{runId:identity.runID,ownerEpoch:identity.ownerEpoch}:identity&&'goalID'in identity?{goalId:identity.goalID}:{})});
            if(!result||result.schemaVersion!==1||typeof result.supported!=='boolean'||
              (result.goalID!==undefined&&(!valid(result.goalID)||identity&&'goalID'in identity&&result.goalID!==identity.goalID))||
              (result.status!==undefined&&!['ok','busy','unavailable','unsupported','foreign'].includes(result.status))||
              (result.state!==undefined&&!['none','active','paused','stopped','completed','blocked'].includes(result.state))||
              (result.reason!==undefined&&(typeof result.reason!=='string'||result.reason.length>1000))||
              (result.supported&&result.status==='ok'&&!result.state)||
              (result.supported&&result.state&&result.state!=='none'&&!result.goalID)||
              (!result.supported&&(result.goalID!==undefined||result.state!==undefined||result.status!==undefined)))throw new Error('Goal control was not acknowledged.');
            return result;
          })();
        },
        desktopControl(operation:'read'|'takeover'|'handback',guidance?:{runID:string;ownerEpoch:string}) {
          if(released||!support.supported)return Promise.reject(new Error('Overlay lease is inactive.'));
          if(operation==='takeover'? !guidance||![guidance.runID,guidance.ownerEpoch].every(value=>value.length>0&&value.length<=128&&!/[\x00-\x1f]/.test(value)):Boolean(guidance))return Promise.reject(new Error('Invalid desktop control identity.'));
          // Management must stay responsive during inference and independent of
          // pending geometry operations. Native code serializes lease changes.
          return (async()=>{
            const result=await invoke<NativeDesktopControl>(command('desktop_control'),{operation,...(guidance?{runId:guidance.runID,ownerEpoch:guidance.ownerEpoch}:{})});
            if(!result||result.schemaVersion!==1||typeof result.supported!=='boolean'||
              (result.supported&&(!['agent','human'].includes(result.holder??'')||typeof result.owned!=='boolean'||!Number.isSafeInteger(result.epoch)||Number(result.epoch)<0||result.owned&&result.holder!=='human'))||
              (!result.supported&&(result.holder!==undefined||result.owned!==undefined||result.epoch!==undefined)))throw new Error('Desktop control was not acknowledged.');
            return result;
          })();
        },
        placement(geometry?:{placement?:number;supportReady?:boolean;seatX:number;seatY:number;feetY:number;hit:{x:number;y:number;width:number;height:number}},presenting=false) {
          if(released||!support.supported)return Promise.reject(new Error('Overlay lease is inactive.'));
          return perform(()=>invoke<number|{errand?:import('./driveStage.js').Errand|null;front?:{x:number;y:number;width:number;height:number}|null;kind:number;windowNotice?:import('./life.js').Observation|null;systemQuiet?:boolean;dismissPerformance?:boolean;guidance?:NativeGuidanceState;spaceTransitions?:number;avatarClicks?:number;avatarDoubleClicks?:number;avatarSingleClicks?:number;panelPosition?:{x:number;y:number;dragging:boolean};avatarContextClick?:{revision:number;x:number;y:number};pointerClick?:{revision:number;x:number;y:number};supportSurface?:import('./hairSurfaceOcclusion.js').SupportSurface|null;visibleViewport?:{x:number;y:number;width:number;height:number};cursor:{x:number;y:number}|null}>(command('placement'),{geometry:geometry??null,...(presenting?{presenting:true}:{})}));
        },
        moveBy(x: number, y: number) {
          if (released || !support.supported) return Promise.reject(new Error('Overlay lease is inactive.'));
          if (![x,y].every(Number.isFinite) || Math.abs(x)>4096 || Math.abs(y)>4096) return Promise.reject(new Error('Invalid movement.'));
          return perform(() => invoke<void>(command('move_by'),{ x,y }));
        },
        setVisible(visible: boolean) {
          if (released) return Promise.reject(new Error('Overlay lease is inactive.'));
          return perform(() => invoke<boolean>(command('set_visible'), {visible}));
        },
        release() {
          if (released) return Promise.resolve(); released = true;
          if (--users === 0) return perform(() => invoke<void>(command('dispose')));
          return Promise.resolve();
        },
      };
    },
  };
}
export type NativeOverlay = ReturnType<typeof createNativeOverlay>;
export type NativeOverlayLease = Awaited<ReturnType<NativeOverlay['acquire']>>;
