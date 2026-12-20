import { emitTo } from "@tauri-apps/api/event";
import { useEffect, useRef, useState } from "react";
import {
  getAssistantSetupStatus, isTauriEnvironment, prepareAssistantSetup, subscribeAssistantSetup,
  subscribeComponentDownload, subscribeOllamaProgress, type NativeSetupStatus,
  type NativeComponentDownload, type NativeOllamaProgress,
} from "./tauriBridge.js";

/** Shared by the main window and the Avatar overlay. The payload is whether setup is hidden. */
export const setupVisibilityEvent = "assistant://setup-visibility";

export function useNativeSetup(enabled = true) {
  const [setup, setSetup] = useState<NativeSetupStatus | null>(null);
  const [download, setDownload] = useState<NativeComponentDownload>();
  const [modelDownload, setModelDownload] = useState<NativeOllamaProgress>();
  const [loading, setLoading] = useState(true);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string>();
  const revision = useRef(0);

  useEffect(() => {
    if (!enabled || !isTauriEnvironment() || import.meta.env.VITE_ASSISTANT_E2E === "1") {
      setLoading(false);
      return;
    }
    let active = true;
    const stops: (() => void)[] = [];
    const register = (stop: () => void) => { if (active) stops.push(stop); else stop(); };
    const readStatus = async () => {
      if (!active) return;
      const observed = revision.current;
      try {
        const value = await getAssistantSetupStatus();
        if (active && observed === revision.current) setSetup(value);
      } finally {
        if (active) setLoading(false);
      }
    };
    // Subscribe before reading durable state so a short setup cannot be missed.
    void subscribeAssistantSetup(value => {
      if (!active) return;
      revision.current++;
      setSetup(value);
      setRetryError(undefined);
      setLoading(false);
    }).then(register, () => undefined).then(readStatus).catch(() => undefined);
    void subscribeComponentDownload(value => { if (active) setDownload(value); }).then(register).catch(() => undefined);
    void subscribeOllamaProgress(value => { if (active) setModelDownload(value); }).then(register).catch(() => undefined);
    return () => { active = false; revision.current++; stops.forEach(stop => stop()); };
  }, [enabled]);

  async function retry() {
    if (retrying || setup?.state === "running") return;
    setRetrying(true);
    setRetryError(undefined);
    void emitTo({ kind: "Any" }, setupVisibilityEvent, false).catch(() => undefined);
    const observed = revision.current;
    try {
      const value = await prepareAssistantSetup();
      if (value && observed === revision.current) {
        revision.current++;
        setSetup(value);
      }
    } catch (error) {
      if (observed === revision.current) {
        setRetryError(error instanceof Error ? error.message : typeof error === "string" ? error : "Setup could not resume.");
      }
    } finally {
      setRetrying(false);
    }
  }

  return { setup, download, modelDownload, loading, retrying, retryError, retry };
}
