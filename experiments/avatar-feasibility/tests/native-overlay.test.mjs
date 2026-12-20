import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeOverlay } from '../dist-extension/desktopExtension.js';
test('denied or absent native adapter preserves manual positioning without throwing',async()=>{
 const commands=[];const overlay=createNativeOverlay(async(name)=>{commands.push(name);throw new Error('not available');});
 const lease=await overlay.acquire();assert.equal(lease.supported,false);assert.match(lease.reason,/normal window/);
 await assert.rejects(lease.moveBy(1,1),/inactive/);await lease.release().catch(()=>undefined);
 assert.deepEqual(commands,['plugin:assistant-avatar-overlay|attach','plugin:assistant-avatar-overlay|dispose']);
});
test('shared leases attach once and final teardown restores once; stale commands fail',async()=>{
 const commands=[];const overlay=createNativeOverlay(async(name,args)=>{commands.push({name,args});return {supported:true,nonactivating:true};});
 const one=await overlay.acquire(),two=await overlay.acquire();assert.equal(commands.length,1);
 await one.release();assert.equal(commands.length,1);await two.moveBy(10,-10);
 await two.setRegions([{x:-10,y:0,width:20,height:10}],{width:420,height:660});
 assert.deepEqual(commands[2].args.regions,[{x:0,y:0,width:10,height:10}]);
 await two.release();await two.release();assert.equal(commands.filter(c=>c.name.endsWith('|dispose')).length,1);
 await assert.rejects(two.moveBy(1,1),/inactive/);
});
test('remount is serialized after old teardown rather than detaching the new panel',async()=>{
 const commands=[];const overlay=createNativeOverlay(async(name)=>{commands.push(name.split('|')[1]);return {supported:true,nonactivating:true};});
 const first=await overlay.acquire();const cleanup=first.release();const remount=overlay.acquire();await cleanup;
 const second=await remount;assert.deepEqual(commands,['attach','dispose','attach']);await second.release();
});

test('show/hide uses the same serialized lease without remounting or reading arbitrary paths',async()=>{
 const commands=[];const overlay=createNativeOverlay(async(name,args)=>{commands.push({name,args});if(name.endsWith('|attach'))return {supported:true,nonactivating:true};return args?.visible;});
 const lease=await overlay.acquire();for(const visible of [false,true,false,true])assert.equal(await lease.setVisible(visible),visible);
 assert.equal(commands.filter(c=>c.name.endsWith('|attach')).length,1);assert.equal(commands.filter(c=>c.name.endsWith('|set_visible')).length,4);
 await overlay.readSelectedModel();assert.deepEqual(commands.at(-1),{name:'plugin:assistant-avatar-overlay|read_selected_model',args:undefined});
 await lease.release();await assert.rejects(lease.setVisible(true),/inactive/);
});

test('scene settings read the native tray and dispatch on the same lease; released callers fail',async()=>{
 const calls=[],menu=[{id:'avatar-wave',label:'Wave',enabled:true}];
 const overlay=createNativeOverlay(async(name,args)=>{calls.push({name,args});return name.endsWith('|attach')?{supported:true,nonactivating:true}:name.endsWith('|settings_menu')?menu:undefined;});
 const lease=await overlay.acquire();assert.deepEqual(await lease.settingsMenu(),menu);
 await lease.settingsAction('avatar-wave');assert.deepEqual(calls.at(-1),{name:'plugin:assistant-avatar-overlay|settings_action',args:{id:'avatar-wave'}});
 await lease.release();await assert.rejects(lease.settingsMenu(),/inactive/);await assert.rejects(lease.settingsAction('avatar-wave'),/inactive/);
});
