import type { CSSProperties, ReactNode } from "react";
import { Settings } from "lucide-react";
import { Button, Tooltip } from "../design/index.js";
import { DesktopWindowControls, startWindowDrag, toggleWindowSize } from "./DesktopWindowControls.js";

export type DesktopNavigationView = "chat" | "devices" | "account" | "settings";

/** Shared by Assistant and Avatar's optional chat window. Settings owns navigation. */
export function DesktopNavigationShell({ view, onNavigate, children }: {
  view: DesktopNavigationView;
  onNavigate(view: DesktopNavigationView): void;
  children: ReactNode;
}) {
  const mac = /Mac/.test(navigator.platform);
  const otherNativePlatform = !mac && "__TAURI_INTERNALS__" in window;
  // Settings has its own "Back to chat" control in the navigation column.
  const settingsButton = view === "settings" ? null : <Tooltip label="Settings" side="bottom">
    <Button variant="ghost-muted" size="icon" className="assistant-window-settings" aria-label="Settings" onClick={() => onNavigate("settings")}>
      <Settings strokeWidth={1.75} aria-hidden="true" />
    </Button>
  </Tooltip>;
  return <div className="assistant-focused relative flex h-full min-h-0 bg-background" data-conversation-mode="assistant" style={{ "--assistant-window-controls-clearance": otherNativePlatform ? "44px" : "36px" } as CSSProperties}>
    <div className={`absolute inset-x-3 top-0 z-20 flex items-center gap-1 ${otherNativePlatform ? "h-11 justify-end" : "h-9"}`} aria-label="Window title bar" onMouseDown={startWindowDrag} onDoubleClick={toggleWindowSize}>
      {otherNativePlatform ? settingsButton : null}
      <DesktopWindowControls />
      {!otherNativePlatform ? settingsButton : null}
    </div>
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
  </div>;
}
