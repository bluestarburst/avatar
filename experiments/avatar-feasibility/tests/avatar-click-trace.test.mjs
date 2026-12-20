import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
import {Window} from 'happy-dom';
const source=readFileSync(new URL('../src/avatarClickTrace.ts',import.meta.url),'utf8');
const emitted=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
const {enableAvatarClickTrace,recordAvatarClickTrace,readAvatarClickTrace}=await import('data:text/javascript;base64,'+Buffer.from(emitted).toString('base64'));
test('click trace is opt-in, bounded, in memory and snapshots cannot alter recording',async()=>{
 const window=new Window();try{
  recordAvatarClickTrace(window,'ignored',{surface:1});assert.equal(readAvatarClickTrace(window),null);
  enableAvatarClickTrace(window);
  for(let i=0;i<300;i++)recordAvatarClickTrace(window,'counter',{surface:1,count:i});
  const snapshot=readAvatarClickTrace(window);assert.equal(snapshot.version,1);assert.equal(snapshot.records.length,256);assert.equal(snapshot.sequence,300);
  assert.equal(snapshot.records[0].sequence,45);assert.equal(snapshot.records.at(-1).fields.count,299);
  snapshot.records[0].fields.count=-1;assert.equal(readAvatarClickTrace(window).records[0].fields.count,44);
  window.__assistantAvatarClickTrace.enabled=false;recordAvatarClickTrace(window,'ignored',{});assert.equal(readAvatarClickTrace(window).sequence,300);
  assert.equal(window.localStorage.length,0);assert.equal(window.sessionStorage.length,0);
 }finally{await window.happyDOM.close();}
});
