import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const read=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8');
const swift=read('native/AvatarOverlayController.swift'),bridge=read('native/AvatarOverlayBridge.swift'),rust=read('native/tauri-plugin-assistant-avatar-overlay/src/lib.rs');

test('native double clicks use AppKit clickCount only after a non-drag avatar click',()=>{
  assert.match(swift,/self\.dragClickCount=event\.clickCount/);
  assert.match(swift,/if !dragStarted \{\s*avatarClickCount &\+= 1/);
  assert.match(swift,/Timer\(timeInterval:NSEvent\.doubleClickInterval,repeats:false\)/);
  assert.match(swift,/if event\.clickCount%2==0 \{self\.singleClickTimer\?\.invalidate\(\)/);
  assert.match(swift,/self\.avatarSingleClickCount &\+= 1/);
  assert.match(swift,/!self\.regions\.dropLast\(\)\.contains/);
  for(const symbol of ['single_clicks','double_clicks','panel_position']){
    assert.ok(bridge.includes('@_cdecl("assistant_avatar_overlay_'+symbol+'")'));
    assert.ok(rust.includes('pub fn assistant_avatar_overlay_'+symbol+'('));
    assert.ok(rust.includes('ffi::assistant_avatar_overlay_'+symbol+'('));
  }
});

test('corner placement clamps captured avatar bounds, never the transparent chat window width',()=>{
  const place=swift.slice(swift.indexOf('private func place('),swift.indexOf('private func bottomDockRect('));
  assert.match(place,/anchoredHit=geometry\.hit/);
  assert.match(place,/let hit=anchoredHit \?\? geometry\.hit/);
  assert.match(place,/frame\.minX-hit\.x/);
  assert.match(place,/frame\.maxX-hit\.x-hit\.width/);
  assert.doesNotMatch(place,/frame\.maxX-panel\.frame\.width/);
  assert.match(swift,/panel\.frame\.intersection\(screen\.visibleFrame\)/);
  const placement=rust.slice(rust.indexOf('async fn placement('),rust.indexOf('async fn read_selected_animation('));
  assert.match(placement,/caller\(&window\)\?/);assert.match(placement,/on_main\(window/);
  assert.match(placement,/"panelPosition":\{"x":panel_x,"y":panel_y,"dragging":dragging\}/);
});

test('borrowed panel motion and double-click telemetry reach local chat without backend commands',()=>{
  const ui=read('src/NativeAvatarPresentation.tsx'),surface=read('src/surface.ts'),chat=read('src/avatarChat.ts');
  assert.match(ui,/setPanelPosition\(value\.panelPosition\)/);assert.match(ui,/setAvatarClicks\(value\.avatarClicks,value\.avatarDoubleClicks,value\.avatarSingleClicks\)/);
  assert.match(surface,/chat\?\.panelPosition\(value\)/);assert.match(surface,/chat\?\.avatarClicks\(value,doubleClicks,singleClicks\)/);
  assert.match(chat,/root\.dataset\.nativePanelX/);assert.match(chat,/root\.dataset\.nativeDragging!=='true'/);
  assert.doesNotMatch(chat,/presentation\.dispatch|invoke\(|decide_approval/);
});
