import { useEffect, useRef } from 'react';
import type { AssistantPresentation } from '@assistant/core/presentation';
import { mountAvatarSurface, type AvatarNavigation, type AvatarSurface } from './surface.js';
import type { mountAvatarRenderer } from './renderer.js';
import type { RenderAvatarApproval } from './avatarApproval.js';
import type { RenderAvatarReports, RenderAvatarMarkdown } from './avatarChat.js';
import './style.css';
import {avatarClickTraceSerial,recordAvatarClickTrace} from './avatarClickTrace.js';

export interface AvatarPresentationProps {
  presentation: AssistantPresentation;
  navigation?: AvatarNavigation;
  createRenderer?: typeof mountAvatarRenderer;
  minimal?: boolean;
  externalApproval?: boolean;
  canSend?: boolean;
  renderReports?: RenderAvatarReports;
  renderMarkdown?: RenderAvatarMarkdown;
  renderApproval?: RenderAvatarApproval;
  onSurface?: (surface: AvatarSurface | null) => void;
}

/** Same-tree extension: mounts presentation only; never initializes/stops host. */
export function AvatarPresentation({ presentation, navigation, createRenderer, minimal, canSend, onSurface, externalApproval, renderApproval, renderReports, renderMarkdown }: AvatarPresentationProps) {
  const container = useRef<HTMLDivElement>(null);
  const currentSurface = useRef<AvatarSurface | null>(null);
  const readiness = useRef(canSend);readiness.current=canSend;
  const surfaceCallback=useRef(onSurface);surfaceCallback.current=onSurface;
  const navigationRef = useRef(navigation);
  navigationRef.current = navigation;
  useEffect(() => {
    if (!container.current) return;
    const serial=avatarClickTraceSerial();container.current.dataset.avatarSurfaceSerial=String(serial);
    recordAvatarClickTrace(container.current.ownerDocument.defaultView,'surface.mount',{surface:serial,canSend:canSend!==false});
    const surface = mountAvatarSurface(container.current, presentation, {
      openChat: navigationRef.current?.openChat ? () => navigationRef.current?.openChat?.() : undefined,
      openApproval: navigationRef.current?.openApproval ? () => navigationRef.current?.openApproval?.() : undefined,
    }, createRenderer, {minimal,canSend:readiness.current,externalApproval,renderApproval,renderReports,renderMarkdown});
    currentSurface.current=surface;
    surfaceCallback.current?.(surface);
    return () => {recordAvatarClickTrace(container.current?.ownerDocument.defaultView??null,'surface.dispose',{surface:serial,canSend:canSend!==false});currentSurface.current=null;surfaceCallback.current?.(null);surface.dispose();};
  }, [presentation, createRenderer, minimal, externalApproval, renderApproval, renderReports, renderMarkdown, Boolean(navigation?.openChat), Boolean(navigation?.openApproval)]);
  // Readiness changes affordances, not the lifetime of the loaded VRM or draft.
  useEffect(() => {currentSurface.current?.setCanSend(canSend!==false);}, [canSend]);
  return <div ref={container} className="assistant-avatar-host" />;
}
