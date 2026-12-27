import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const lib=readFileSync(new URL('./src/lib.rs',import.meta.url),'utf8');
const tray=readFileSync(new URL('./src/tray.rs',import.meta.url),'utf8');

function body(source,name){
  const start=source.indexOf('fn '+name+'(');assert.ok(start>=0,`missing function ${name}`);
  const open=source.indexOf('{',start);let depth=1,end=open+1;
  for(;depth&&end<source.length;end++){if(source[end]==='{')depth++;if(source[end]==='}')depth--;}
  assert.equal(depth,0);return source.slice(open+1,end-1);
}

test('all ten registered overlay commands retain the fixed caller guard',()=>{
  const commands=['attach','set_regions','move_by','dispose','set_visible','read_selected_model','placement','read_selected_animation','settings_menu','settings_action'];
  for(const command of commands)assert.match(body(lib,command),/caller\(&window\)\?;/,command);
  assert.match(body(lib,'caller'),/caller_label\(window.label\(\)\)/);
  assert.match(lib,/use window_target::caller_label;/);
});

test('only the explicit app-open action targets main and only known preference/error notifications broadcast',()=>{
  const lookups=[...tray.matchAll(/\.get_webview_window\(([^)]+)\)/g)].map(match=>match[1]);
  assert.deepEqual(lookups,['AVATAR_WINDOW_LABEL','AVATAR_WINDOW_LABEL','AVATAR_WINDOW_LABEL','AVATAR_WINDOW_LABEL','"main"','AVATAR_WINDOW_LABEL']);
  assert.match(tray,/"assistant-open" => \{\s*if let Some\(window\)=current.get_webview_window\("main"\)/);
  const emissions=[...tray.matchAll(/\.emit_to\(([^,]+),/g)].map(match=>match[1]);
  assert.equal(emissions.length,5);assert.ok(emissions.every(target=>target==='AVATAR_WINDOW_LABEL'||target==='"main"'));
  assert.match(tray,/emit_to\("main","assistant-character-wanted",\(\)\)/);
  assert.deepEqual([...tray.matchAll(/\.emit\(([^,]+),/g)].map(match=>match[1]),
    ['"assistant-overlay-preferences"','"assistant-tts-error"','"avatar-preferences-error"','"avatar-preferences-error"']);
  assert.match(body(tray,'present'),/return Err\("Avatar window unavailable\."\.into\(\)\)/);
});

test('closing avatar releases its borrowed content and closes only avatar, never exits shared app',()=>{
  const start=tray.indexOf('"avatar-quit" => {');const end=tray.indexOf('\n            _ =>',start);
  const close=tray.slice(start,end);
  assert.match(close,/get_webview_window\(AVATAR_WINDOW_LABEL\)/);
  assert.ok(close.indexOf('super::release(')<close.indexOf('window.close()'));
  assert.doesNotMatch(close,/\.exit\(/);assert.doesNotMatch(tray.replace('"assistant-quit" => { current.exit(0); },',''),/\.exit\(/);
  assert.match(tray,/"avatar-quit","Close avatar"/);
});
