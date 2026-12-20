import { useEffect, useRef, type HTMLAttributes } from "react";

/** Window-local presentation only; the call keeps its existing audio owner. */
export function useCallPanelDrag(enabled: boolean, visible: boolean) {
  const panelRef = useRef<HTMLElement>(null);
  const position = useRef<{ x: number; y: number } | undefined>(undefined);
  const drag = useRef<{ id: number; x: number; y: number; left: number; top: number;
    prior?: { x: number; y: number }; handle: HTMLElement } | undefined>(undefined);

  function place(point: { x: number; y: number }) {
    const panel = panelRef.current, view = panel?.ownerDocument.defaultView;
    if (!panel || !view) return;
    const rect = panel.getBoundingClientRect();
    const width = panel.ownerDocument.documentElement.clientWidth || view.innerWidth;
    const height = view.innerHeight;
    const topInset = parseFloat(view.getComputedStyle(panel).getPropertyValue("--assistant-call-drag-top")) || 16;
    const minY = Math.min(topInset, Math.max(16, height - rect.height - 16));
    const x = Math.max(16, Math.min(point.x, width - rect.width - 16));
    const y = Math.max(minY, Math.min(point.y, height - rect.height - 16));
    position.current = { x, y };
    Object.assign(panel.style, { position: "fixed", left: `${x}px`, top: `${y}px` });
  }

  function reset() {
    position.current = undefined;
    const panel = panelRef.current;
    if (panel) for (const property of ["position", "left", "top"]) panel.style.removeProperty(property);
  }

  function finish(cancel = false) {
    const current = drag.current;
    if (!current) return;
    drag.current = undefined;
    if (cancel) { if (current.prior) place(current.prior); else reset(); }
    panelRef.current?.removeAttribute("data-dragging");
    if (current.handle.hasPointerCapture(current.id)) current.handle.releasePointerCapture(current.id);
  }

  useEffect(() => {
    if (!enabled || !visible) return;
    const panel = panelRef.current, view = panel?.ownerDocument.defaultView;
    if (!panel || !view) return;
    const resize = () => { finish(); if (position.current) place(position.current); };
    const blur = () => finish(true);
    view.addEventListener("resize", resize);
    view.addEventListener("blur", blur);
    const observer = new view.ResizeObserver(() => { if (position.current) place(position.current); });
    observer.observe(panel);
    return () => { finish(true); observer.disconnect(); view.removeEventListener("resize", resize); view.removeEventListener("blur", blur); };
  }, [enabled, visible]);

  const dragHandleProps: HTMLAttributes<HTMLDivElement> = enabled ? {
    role: "group", tabIndex: 0, "aria-label": "Move call panel",
    title: "Drag to move. Arrow keys move; Home resets position; Escape cancels dragging.",
    onPointerDown(event) {
      if (event.button !== 0 || drag.current || !panelRef.current) return;
      event.preventDefault();
      event.currentTarget.focus({ preventScroll: true });
      const rect = panelRef.current.getBoundingClientRect();
      drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, left: rect.left, top: rect.top,
        prior: position.current && { ...position.current }, handle: event.currentTarget };
      panelRef.current.dataset.dragging = "true";
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    onPointerMove(event) {
      const current = drag.current;
      if (!current || current.id !== event.pointerId) return;
      event.preventDefault();
      place({ x: current.left + event.clientX - current.x, y: current.top + event.clientY - current.y });
    },
    onPointerUp: () => finish(),
    onPointerCancel: () => finish(true),
    onLostPointerCapture: () => finish(true),
    onKeyDown(event) {
      if (event.key === "Escape" && drag.current) { event.preventDefault(); finish(true); return; }
      if (event.key === "Home") { event.preventDefault(); finish(); reset(); return; }
      const directions: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
      const direction = directions[event.key];
      if (!direction || !panelRef.current) return;
      event.preventDefault();
      const rect = panelRef.current.getBoundingClientRect(), step = event.shiftKey ? 32 : 8;
      place({ x: rect.left + direction[0] * step, y: rect.top + direction[1] * step });
    },
  } : {};
  return { panelRef, dragHandleProps };
}
