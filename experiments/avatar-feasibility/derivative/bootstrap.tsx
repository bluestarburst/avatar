import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import '@assistant/beautiful-ui/beautiful-ui.css';
import { invoke } from '@tauri-apps/api/core';
import { cursorPosition } from '@tauri-apps/api/window';
import { listen } from '@tauri-apps/api/event';
import { mountDesktopApp } from '../../../apps/desktop/src/desktopEntry.js';
import { NativeAvatarPresentation } from '../src/NativeAvatarPresentation.js';
import { createNativeOverlay } from '../src/nativeOverlay.js';

// The one canonical host root, using the exact existing auth/E2E/engine lifecycle.
// No baseline bootstrap import, second client, credential copy or runtime pull.
const overlay=createNativeOverlay(invoke);
const readCursor=async()=>{const p=await cursorPosition();return{x:p.x/window.devicePixelRatio-window.screenX,y:p.y/window.devicePixelRatio-window.screenY};};
const subscribeToMenu=(listener:(action:string)=>void)=>listen<string>('avatar-menu',event=>listener(event.payload));
void mountDesktopApp(document.getElementById('app'),{
  renderPresentation: presentation=><NativeAvatarPresentation presentation={presentation} overlay={overlay} subscribeToMenu={subscribeToMenu} readCursor={readCursor}/>,
});
