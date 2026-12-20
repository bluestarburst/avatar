/** A local visual edge spring for desktop wheel/trackpad scrolling. */
export function attachElasticOverscroll(scroller: HTMLElement, content: HTMLElement): () => void {
  const view = scroller.ownerDocument.defaultView;
  if (!view) return () => {};
  const reducedMotion = view.matchMedia("(prefers-reduced-motion: reduce)");
  const property = "--assistant-transcript-overscroll";
  const originalOffset = content.style.getPropertyValue(property);
  let offset = 0, velocity = 0, frame = 0, lastTime = 0, lastInput = 0;
  let edge: "top" | "bottom" | undefined;
  let boundary = 0;
  const paint = () => { content.style.setProperty(property, offset ? `${offset}px` : originalOffset); };
  const animate = (now: number) => {
    frame = 0;
    const dt = Math.min(0.032, (now - lastTime) / 1000 || 0.016);
    lastTime = now;
    if (now - lastInput > 80) {
      velocity += (-240 * offset - 28 * velocity) * dt;
      offset += velocity * dt;
    }
    if (now - lastInput > 80 && Math.abs(offset) < 0.15 && Math.abs(velocity) < 1) {
      offset = velocity = 0;
      edge = undefined;
      paint();
      return;
    }
    paint();
    frame = view.requestAnimationFrame(animate);
  };
  const wheel = (event: WheelEvent) => {
    if (event.ctrlKey || reducedMotion.matches || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    const maximum = edge ? boundary : Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const top = scroller.scrollTop <= 1 && event.deltaY < 0;
    const bottom = scroller.scrollTop >= maximum - 1 && event.deltaY > 0;
    if (!top && !bottom) {
      if (edge) { offset = velocity = 0; edge = undefined; paint(); }
      return;
    }
    event.preventDefault();
    if (!edge) boundary = maximum;
    edge = top ? "top" : "bottom";
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroller.clientHeight : 1);
    const limit = Math.min(72, Math.max(24, scroller.clientHeight * 0.08));
    offset = Math.max(-limit, Math.min(limit, offset - delta * 0.25 * (1 - Math.abs(offset) / limit)));
    velocity = 0;
    lastInput = view.performance.now();
    paint();
    if (!frame) { lastTime = lastInput; frame = view.requestAnimationFrame(animate); }
  };
  scroller.addEventListener("wheel", wheel, { passive: false });
  return () => {
    scroller.removeEventListener("wheel", wheel);
    view.cancelAnimationFrame(frame);
    if (originalOffset) content.style.setProperty(property, originalOffset);
    else content.style.removeProperty(property);
  };
}
