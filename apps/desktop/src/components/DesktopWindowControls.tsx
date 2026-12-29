import { getCurrentWindow } from "@tauri-apps/api/window";
import { Maximize2, Minus, Square, X } from "lucide-react";
import { useEffect, useState, type MouseEvent } from "react";
import { Button } from "../design/index.js";

function nativeWindow() {
  return "__TAURI_INTERNALS__" in window ? getCurrentWindow() : undefined;
}
const isMac = () => /Mac/.test(navigator.platform);
const run = (operation: Promise<unknown> | undefined) => { void operation?.catch(error => console.error("[Window controls]", error)); };
function isDragTarget(event: MouseEvent<HTMLElement>) {
  return event.button === 0 && !(event.target instanceof Element && event.target.closest("button, input, textarea, a, [role='button'], [role='switch'], [role='dialog']"));
}
export function startWindowDrag(event: MouseEvent<HTMLElement>) {
  if (isDragTarget(event) && event.detail < 2) run(nativeWindow()?.startDragging());
}
export function toggleWindowSize(event: MouseEvent<HTMLElement>) {
  if (isDragTarget(event)) run(nativeWindow()?.toggleMaximize());
}

export function DesktopWindowControls({ onFullscreenChange }: { onFullscreenChange?(fullscreen: boolean): void } = {}) {
  const [fullscreen, setFullscreen] = useState(false);
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    const appWindow = nativeWindow();
    if (!appWindow) {
      const refresh = () => onFullscreenChange?.(Boolean(document.fullscreenElement));
      refresh();
      document.addEventListener("fullscreenchange", refresh);
      return () => document.removeEventListener("fullscreenchange", refresh);
    }
    let active = true;
    let unlisten: (() => void) | undefined;
    const refresh = () => {
      run(appWindow.isFullscreen().then(value => {
        if (active) { setFullscreen(value); onFullscreenChange?.(value); }
      }));
      run(appWindow.isMaximized().then(value => { if (active) setMaximized(value); }));
    };
    refresh();
    run(appWindow.onResized(refresh).then(stop => { if (active) unlisten = stop; else stop(); }));
    return () => { active = false; unlisten?.(); };
  }, [onFullscreenChange]);
  if (!nativeWindow()) return null;
  // Reserve the native button strip, accounting for the title bar gap and
  // the gear's internal/optical inset to leave a 12pt visible gap.
  if (isMac()) return fullscreen ? null : <div className="w-[58px] shrink-0 self-stretch" aria-hidden="true" data-native-traffic-lights />;
  return <div className="flex shrink-0 items-center gap-1" aria-label="Window controls">
    <Button variant="ghost-muted" size="icon" aria-label="Minimize window" onClick={() => run(nativeWindow()?.minimize())}><Minus aria-hidden="true" /></Button>
    <Button variant="ghost-muted" size="icon" aria-label={maximized ? "Restore window" : "Maximize window"} onClick={() => run(nativeWindow()?.toggleMaximize())}>{maximized ? <Maximize2 aria-hidden="true" /> : <Square aria-hidden="true" />}</Button>
    <Button variant="ghost-muted" size="icon" aria-label="Close window" className="hover:bg-destructive hover:text-on-destructive" onClick={() => run(nativeWindow()?.close())}><X aria-hidden="true" /></Button>
  </div>;
}
