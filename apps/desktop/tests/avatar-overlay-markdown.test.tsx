// @vitest-environment happy-dom
import {act} from 'react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import type {AssistantPresentationSnapshot} from '@assistant/core/presentation';
import {renderAvatarMarkdown} from '../src/avatar/avatarMarkdown.js';
import {avatarComposerMarkup,mountAvatarChat} from '../../../experiments/avatar-feasibility/src/avatarChat.js';

beforeEach(()=>vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true));
afterEach(()=>vi.unstubAllGlobals());

it('reveals hover history only after its Markdown is populated, retaining the readable newest bubble',async()=>{
  const host=document.createElement('div');
  host.innerHTML='<div data-stage></div>'+avatarComposerMarkup;document.body.append(host);
  const speech=host.querySelector<HTMLElement>('[data-speech]')!;
  const snapshot={workspace:{activeConversationId:'persona',projections:{persona:{messages:[
    {messageId:'first',conversationId:'persona',role:'user',status:'final',text:'**Earlier question**'},
    {messageId:'second',conversationId:'persona',role:'assistant',status:'final',text:'## Earlier result\n\nA longer answer with several lines.\n\n- Evidence\n- Finding'},
    {messageId:'latest',conversationId:'persona',role:'assistant',status:'final',text:'**Newest answer**'},
  ],streaming:[]}}},activity:{conversationId:'persona',phase:'idle'}} as unknown as AssistantPresentationSnapshot;
  const chat=mountAvatarChat(host,()=>({hit:{x:30,y:20,width:180,height:260}}),true,undefined,renderAvatarMarkdown);
  try{
    await act(async()=>{chat.update(snapshot);});
    const newest=speech.lastElementChild;
    expect(newest?.textContent).toBe('Newest answer');
    await act(async()=>{
      speech.dispatchEvent(new PointerEvent('pointerenter'));
      // Observe the same event turn, before concurrent Markdown commits.
      // An empty bubble must never enter the visible scrollport for measurement.
      expect([...speech.children].every(bubble=>Boolean(bubble.textContent?.trim()))).toBe(true);
      expect(speech.lastElementChild).toBe(newest);
    });
    expect(speech.children).toHaveLength(3);
    expect(speech.firstElementChild?.querySelector('strong')?.textContent).toBe('Earlier question');
    expect(speech.querySelector('h2')?.textContent).toBe('Earlier result');
    expect(speech.lastElementChild).toBe(newest);
    await act(async()=>{speech.dispatchEvent(new PointerEvent('pointerleave'));speech.dispatchEvent(new Event('scrollend'));});
    await act(async()=>{
      speech.dispatchEvent(new PointerEvent('pointerenter'));
      expect([...speech.children].every(bubble=>Boolean(bubble.textContent?.trim()))).toBe(true);
    });
    expect(speech.children).toHaveLength(3);
  }finally{await act(async()=>{chat.dispose();});host.remove();}
});

it('formats canonical overlay bubbles safely and retains a streaming bubble and its report action',async()=>{
  const host=document.createElement('div');
  host.innerHTML='<div data-stage></div>'+avatarComposerMarkup;document.body.append(host);
  const speech=host.querySelector<HTMLElement>('[data-speech]')!;
  const report={assetId:'a'.repeat(64),byteLength:32,title:'findings.md'};
  const projection={messages:[
    {messageId:'user',conversationId:'persona',role:'user',status:'final',text:'Please check **sources**.'},
    {messageId:'answer',conversationId:'persona',role:'assistant',status:'streaming',text:'## Findings\n\n**Accurate** and *brief*.\n\n1. Read the source\n2. Check `code`\n\n[Paper](https://example.com/paper)\n\n[Unsafe](javascript:alert(1))\n\n<img src=x onerror=alert(1)>',parts:[]},
  ],streaming:[]};
  const snapshot={workspace:{activeConversationId:'persona',projections:{persona:projection}},activity:{conversationId:'persona',phase:'idle'}} as unknown as AssistantPresentationSnapshot;
  const chat=mountAvatarChat(host,()=>({hit:{x:30,y:20,width:180,height:260}}),true,(node)=>{
    const button=document.createElement('button');button.textContent='Open findings.md';node.append(button);
    return()=>button.remove();
  },renderAvatarMarkdown);
  try{
    await act(async()=>{chat.update(snapshot);});
    await act(async()=>{speech.dispatchEvent(new PointerEvent('pointerenter'));});
    expect(speech.querySelector('h2')?.textContent).toBe('Findings');
    expect(speech.querySelector('[data-role="user"] strong')?.textContent).toBe('sources');
    expect(speech.querySelector('[data-role="assistant"] strong')?.textContent).toBe('Accurate');
    expect(speech.querySelector('em')?.textContent).toBe('brief');
    expect(speech.querySelectorAll('ol li')).toHaveLength(2);
    expect(speech.querySelector('code')?.textContent).toBe('code');
    expect(speech.querySelector('a')?.getAttribute('href')).toBe('https://example.com/paper');
    expect(speech.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(speech.querySelector('img')).toBeNull();
    const bubble=speech.querySelector('[data-message-id="answer"]');
    projection.messages[1].text+='\n\nVerified.';
    await act(async()=>{chat.update(snapshot);});
    expect(speech.querySelector('[data-message-id="answer"]')).toBe(bubble);
    expect(bubble?.textContent).toContain('Verified.');
    projection.messages[1].status='final';
    projection.messages[1].parts=[{kind:'text',resultReports:[report]}] as never[];
    await act(async()=>{chat.update(snapshot);});
    expect(bubble?.querySelector('[data-report-actions] button')?.textContent).toBe('Open findings.md');
    expect(speech.querySelectorAll('[data-message-id="answer"]')).toHaveLength(1);
  }finally{
    await act(async()=>{chat.dispose();});host.remove();
  }
});
