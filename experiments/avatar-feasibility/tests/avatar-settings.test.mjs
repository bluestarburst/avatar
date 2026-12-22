import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
import {Window} from 'happy-dom';

const at=name=>new URL('../src/'+name,import.meta.url);
const js=name=>ts.transpileModule(readFileSync(at(name),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
const dataURL=text=>'data:text/javascript;base64,'+Buffer.from(text).toString('base64');
const scale=dataURL(js('avatarUiScale.ts').replace("'./chatState.mjs'",JSON.stringify(at('chatState.mjs').href)));
const {mountAvatarSettings}=await import(dataURL(js('avatarSettings.ts').replace("'./avatarUiScale.js'",JSON.stringify(scale)).replace("'./settingsState.mjs'",JSON.stringify(at('settingsState.mjs').href))));

const settle=()=>new Promise(resolve=>setTimeout(resolve,0));
function setup(t,geometry={hit:{x:100,y:100,width:100,height:300}}){
  const window=new Window({width:1200,height:800}),names=['window','document','innerWidth','innerHeight','Element','HTMLElement','Node','AbortController'],old=names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]);
  for(const name of names)Object.defineProperty(globalThis,name,{configurable:true,writable:true,value:name==='window'?window:window[name]});
  const root=window.document.createElement('div');root.innerHTML='<div data-stage></div>';window.document.body.append(root);
  root.getBoundingClientRect=()=>({left:0,top:0,right:1200,bottom:800,width:1200,height:800,x:0,y:0});
  const chosen=[],settings=mountAvatarSettings(root,{geometry:()=>geometry,
    read:async()=>[{id:'wave',label:'Wave',enabled:true},{id:'more',label:'Movement',enabled:true,items:[{id:'hang',label:'Hang',enabled:true}]}],action:async id=>{chosen.push(id);},error:assert.fail});
  t.after(async()=>{settings.dispose();for(const [name,value] of old)if(value)Object.defineProperty(globalThis,name,value);else delete globalThis[name];await window.happyDOM.close();});
  const popup=root.querySelector('.avatar-settings');popup.getBoundingClientRect=()=>({x:220,y:100,left:220,top:100,right:456,bottom:200,width:236,height:100});
  const mouse=(node,type,x,y)=>node.dispatchEvent(new window.MouseEvent(type,{bubbles:true,cancelable:true,clientX:x,clientY:y}));
  const press=(label,x,y)=>{const button=[...popup.querySelectorAll('button')].find(node=>node.textContent.includes(label));mouse(button,'pointerdown',x,y);button.click();};
  return{settings,popup,chosen,press,openFromPage(){const stage=root.querySelector('[data-stage]');mouse(stage,'pointerdown',150,200);mouse(stage,'contextmenu',150,200);}};
}

test('the native report of a right-click the page already handled does not reopen the menu after a choice',async t=>{
  const {settings,popup,chosen,press,openFromPage}=setup(t);
  openFromPage();await settle();assert.equal(popup.hidden,false);
  press('Wave',300,120);assert.deepEqual(chosen,['wave']);assert.equal(popup.hidden,true);
  settings.setContextClick({revision:1,x:150,y:200});await settle();
  assert.equal(popup.hidden,true);
});

test('a late native report of a submenu press does not close the submenu, but a press elsewhere does',async t=>{
  const {settings,popup,press,openFromPage}=setup(t);
  openFromPage();await settle();press('Movement',300,260);
  settings.setPointerClick({revision:2,x:300,y:260});assert.equal(popup.hidden,false);assert.match(popup.textContent,/Hang/);
  settings.setPointerClick({revision:3,x:900,y:600});assert.equal(popup.hidden,true);
});

test('a submenu near the screen edge stays under the pointer that opened it',async t=>{
  const {settings,popup,press}=setup(t,{hit:{x:900,y:600,width:180,height:190},head:{x:940,y:640,width:44,height:44}});
  Object.defineProperty(popup,'scrollHeight',{get:()=>popup.querySelectorAll('button').length&&popup.textContent.includes('Hang')?180:560});
  settings.setContextClick({revision:1,x:960,y:660});await settle();
  const left=popup.style.left;assert.ok(parseFloat(left)<940,'the menu opened on the left');
  press('Movement',800,500);assert.match(popup.textContent,/Hang/);assert.equal(popup.style.left,left);
});

test('a right-click only the native overlay saw still opens the menu',async t=>{
  const {settings,popup}=setup(t);
  settings.setContextClick({revision:1,x:150,y:200});await settle();assert.equal(popup.hidden,false);
});
