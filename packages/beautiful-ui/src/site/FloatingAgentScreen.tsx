import { useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import AgentScreen from "../primitives/AgentScreen.js";

type Point = { x: number; y: number };

/** Keep the latest real computer capture visible over the conversation. */
export function FloatingAgentScreen({ anchor, captureId, dataUrl }: {
  anchor: RefObject<HTMLElement | null>;
  captureId: string;
  dataUrl: string;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointerId: number; pointerX: number; pointerY: number; origin: Point } | null>(null);
  const moved = useRef(false);
  const [dragging, setDragging] = useState(false);
  const [position, setPosition] = useState<Point | null>(null);

  function bounds() {
    const chat = anchor.current?.closest<HTMLElement>('[aria-label="Avatar chat"]');
    const rect = chat?.getBoundingClientRect() ?? new DOMRect(0, 0, window.innerWidth, window.innerHeight);
    const viewport = window.visualViewport;
    const right = Math.min(rect.right, (viewport?.offsetLeft ?? 0) + (viewport?.width ?? window.innerWidth));
    const bottom = Math.min(rect.bottom, (viewport?.offsetTop ?? 0) + (viewport?.height ?? window.innerHeight));
    return { left: Math.max(rect.left, viewport?.offsetLeft ?? 0), top: Math.max(rect.top, viewport?.offsetTop ?? 0), right, bottom };
  }

  function clamp(point: Point): Point {
    const box = bounds();
    const width = panel.current?.offsetWidth ?? 340;
    const height = panel.current?.offsetHeight ?? 240;
    return {
      x: Math.max(box.left + 8, Math.min(point.x, Math.max(box.left + 8, box.right - width - 8))),
      y: Math.max(box.top + 8, Math.min(point.y, Math.max(box.top + 8, box.bottom - height - 8))),
    };
  }

  useLayoutEffect(() => {
    const chat = anchor.current?.closest<HTMLElement>('[aria-label="Avatar chat"]');
    const place = () => setPosition((current) => {
      if (current) return clamp(current);
      const box = bounds();
      return clamp({ x: box.right - (panel.current?.offsetWidth ?? 340) - 16, y: box.top + 16 });
    });
    place();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(place) : null;
    if (chat) observer?.observe(chat);
    if (panel.current) observer?.observe(panel.current);
    window.addEventListener("resize", place);
    window.visualViewport?.addEventListener("resize", place);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("resize", place);
    };
  }, [anchor]);

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (!panel.current?.contains(event.target as Node)) return;
    if (!position || event.button !== 0 || event.isPrimary === false) return;
    const preview = (event.target as Element).closest<HTMLButtonElement>("button");
    if (!preview) return;
    moved.current = false;
    setDragging(true);
    drag.current = { pointerId: event.pointerId, pointerX: event.clientX, pointerY: event.clientY, origin: position };
    // Capture on the clickable preview so an ordinary release still opens it.
    // Capturing on the wrapper retargets the browser's click away from the button.
    preview.setPointerCapture(event.pointerId);
  }

  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    if (!drag.current || drag.current.pointerId !== event.pointerId) return;
    if (Math.hypot(event.clientX - drag.current.pointerX, event.clientY - drag.current.pointerY) > 4) moved.current = true;
    if (!moved.current) return;
    setPosition(clamp({
      x: drag.current.origin.x + event.clientX - drag.current.pointerX,
      y: drag.current.origin.y + event.clientY - drag.current.pointerY,
    }));
  }

  function endDrag(event: PointerEvent<HTMLDivElement>) {
    if (!drag.current || drag.current.pointerId !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
  }

  if (typeof document === "undefined") return null;
  return createPortal(
    <div ref={panel} data-floating-agent-screen data-hermes-capture={captureId} data-dragging={dragging || undefined}
      className="group/floating fixed z-40 w-[min(22rem,calc(100vw-1rem))] touch-none select-none bg-transparent p-0"
      style={{ left: position?.x ?? -1000, top: position?.y ?? -1000, visibility: position ? "visible" : "hidden" }}
      onPointerDown={startDrag} onPointerMove={moveDrag}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onClickCapture={(event) => { if (moved.current) { event.preventDefault(); event.stopPropagation(); } }}
      onKeyDown={(event) => {
        if (!panel.current?.contains(event.target as Node)) return;
        if (event.key === "Enter" || event.key === " ") moved.current = false;
        if (!position) return;
        const delta = event.key === "ArrowLeft" ? [-16, 0] : event.key === "ArrowRight" ? [16, 0] : event.key === "ArrowUp" ? [0, -16] : event.key === "ArrowDown" ? [0, 16] : null;
        if (!delta) return;
        event.preventDefault();
        setPosition(clamp({ x: position.x + delta[0]!, y: position.y + delta[1]! }));
      }}>
      <AgentScreen agentName="Hermes" streamSrc={dataUrl} liveViewer draggablePreview />
    </div>,
    document.body,
  );
}
