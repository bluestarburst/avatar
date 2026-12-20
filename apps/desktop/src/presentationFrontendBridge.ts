import {emitTo,listen} from '@tauri-apps/api/event';
import {PRESENTATION_FRONTEND_EVENT,type PresentationFrontendPort} from '@assistant/core/presentation';

/** Existing Tauri event transport, fixed to the two local frontend WebViews. */
export function createPresentationFrontendPort(role:'host'|'avatar'):PresentationFrontendPort {
  const own=role==='host'?'main':'avatar';
  const other=role==='host'?'avatar':'main';
  return {
    async listen(receive){return listen<unknown>(PRESENTATION_FRONTEND_EVENT,event=>receive(event.payload),{target:{kind:'Webview',label:own}});},
    async send(message){await emitTo({kind:'Webview',label:other},PRESENTATION_FRONTEND_EVENT,message);},
  };
}
