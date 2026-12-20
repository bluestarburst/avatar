import { useEffect, useRef } from "react";
import { appToastQueue as queue } from "../appToasts.js";
import type { NativeSetupStatus } from "../tauriBridge.js";

/** Native setup remains the owner. Only stage/state changes create notifications. */
export function SetupNotifications({ setup }: { setup: NativeSetupStatus | null }) {
  const key = useRef<string | undefined>(undefined);
  const observedRunning = useRef(false);
  const state = setup?.state, stage = setup?.stage;
  useEffect(() => {
    if (!setup) return;
    if (state === "ready" && !observedRunning.current) return;
    if (key.current) queue.close(key.current);
    if (state === "running") observedRunning.current = true;
    key.current = queue.add({ title: state === "ready" ? "Your assistant is ready" : state === "error" ? "Setup needs attention" : "Preparing your assistant",
      description: state === "error" ? "Open setup details to retry or adjust your model." : state === "ready" ? "Conversation and work are available." : undefined, variant: state === "error" ? "danger" : state === "ready" ? "success" : "default", isLoading: state === "running" },
      { timeout: state === "running" || state === "error" ? 0 : 5000 });
    // Progress bytes and repeated diagnostic messages are intentionally quiet.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, stage]);
  // The queue is shared with device toasts: close only this component's toast.
  useEffect(() => () => { if (key.current) queue.close(key.current); }, []);
  return null;
}
