import { describe, expect, it, vi } from "vitest";
import type { AssistantPresentation, AssistantPresentationSnapshot } from "@assistant/core/presentation";
import { createDesktopPresentationNavigation, createPresentationPromptReadinessSource, projectDesktopPromptReadiness, withDesktopPromptReadiness } from "../src/assistantPresentation.js";
function existingOwner() {
 const snapshot:AssistantPresentationSnapshot={contractVersion:1,workspace:{conversations:[],projections:{},drafts:{},outbox:[],appliedCursor:"0",hintedCursor:"0",errors:[]},activity:{phase:"idle",conversationId:null,runId:null},capabilities:{cancelRun:true}};
 const listeners=new Set<()=>void>();const stop=vi.fn();
 const presentation:AssistantPresentation={getSnapshot:()=>snapshot,subscribe:listener=>{listeners.add(listener);return()=>{listeners.delete(listener);stop();};},dispatch:vi.fn(async()=>{})};
 return{presentation,snapshot,stop,notify:()=>{for(const listener of listeners)listener();}};
}
describe("existing desktop owner presentation",()=>{
 it("defaults unknown and forwards live readiness updates without creating or replacing an owner",async()=>{
  const owner=existingOwner();const readiness=createPresentationPromptReadinessSource();const facade=withDesktopPromptReadiness(owner.presentation,readiness);const listener=vi.fn();const stop=facade.subscribe(listener);
  expect(facade.getSnapshot().promptReadiness).toEqual({state:"unknown"});expect(facade.getSnapshot().workspace).toBe(owner.snapshot.workspace);
  readiness.update({state:"not_ready",reason:"runtime_loading"});expect(listener).toHaveBeenCalledOnce();expect(facade.getSnapshot().promptReadiness).toEqual({state:"not_ready",reason:"runtime_loading"});
  readiness.update({state:"not_ready",reason:"runtime_loading"});expect(listener).toHaveBeenCalledOnce();readiness.update({state:"ready"});owner.notify();expect(listener).toHaveBeenCalledTimes(3);
  await facade.dispatch({kind:"submit_prompt",text:"same owner"});expect(owner.presentation.dispatch).toHaveBeenCalledExactlyOnceWith({kind:"submit_prompt",text:"same owner"});
  stop();stop();readiness.update({state:"unknown"});owner.notify();expect(listener).toHaveBeenCalledTimes(3);expect(owner.stop).toHaveBeenCalledOnce();
 });
 it("retires disposed owner readiness permanently before a replacement source becomes ready",()=>{
  const old=existingOwner();const oldReadiness=createPresentationPromptReadinessSource();const oldFacade=withDesktopPromptReadiness(old.presentation,oldReadiness);const notify=vi.fn();oldFacade.subscribe(notify);
  oldReadiness.update({state:"ready"});expect(oldFacade.getSnapshot().promptReadiness?.state).toBe("ready");oldReadiness.dispose();expect(oldFacade.getSnapshot().promptReadiness).toEqual({state:"unknown"});expect(notify).toHaveBeenCalledTimes(2);
  const nextReadiness=createPresentationPromptReadinessSource();const nextFacade=withDesktopPromptReadiness(existingOwner().presentation,nextReadiness);nextReadiness.update({state:"ready"});oldReadiness.update({state:"ready"});expect(nextFacade.getSnapshot().promptReadiness?.state).toBe("ready");expect(oldFacade.getSnapshot().promptReadiness?.state).toBe("unknown");expect(notify).toHaveBeenCalledTimes(2);
 });
 it("projects the canonical composer predicate and archived/loading restrictions without guessing readiness",()=>{
  expect(projectDesktopPromptReadiness({})).toEqual({state:"unknown"});expect(projectDesktopPromptReadiness({workspaceReady:false,runtimeReady:true})).toEqual({state:"not_ready",reason:"workspace_loading"});
  expect(projectDesktopPromptReadiness({workspaceReady:true,runtimeReady:false,runtimeLoading:true})).toEqual({state:"not_ready",reason:"runtime_loading"});expect(projectDesktopPromptReadiness({workspaceReady:true,runtimeReady:false})).toEqual({state:"not_ready",reason:"runtime_unavailable"});
  expect(projectDesktopPromptReadiness({workspaceReady:true,runtimeReady:true,archived:true})).toEqual({state:"not_ready",reason:"conversation_archived"});expect(projectDesktopPromptReadiness({workspaceReady:true,runtimeReady:true,archived:false})).toEqual({state:"ready"});
 });
 it("reveals the existing chat/approval shell and never dispatches a permission decision",()=>{
  const owner=existingOwner();const selectChat=vi.fn();const setOpen=vi.fn();const focus=vi.fn();const navigation=createDesktopPresentationNavigation(selectChat,setOpen,focus);
  expect(selectChat).not.toHaveBeenCalled();navigation.openChat();expect(selectChat).toHaveBeenCalledOnce();expect(setOpen).toHaveBeenLastCalledWith(true);expect(focus).not.toHaveBeenCalled();
  navigation.openApproval();expect(selectChat).toHaveBeenCalledTimes(2);expect(setOpen).toHaveBeenLastCalledWith(true);expect(focus).toHaveBeenCalledOnce();navigation.closeShell();expect(setOpen).toHaveBeenLastCalledWith(false);expect(owner.presentation.dispatch).not.toHaveBeenCalled();
 });
});
