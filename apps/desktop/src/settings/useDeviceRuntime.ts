import { useCallback, useEffect, useRef, useState } from "react";
import type { DeviceRuntimeDownloadProgress, DeviceRuntimeSnapshot } from "@assistant/core/browser";
import type { DeviceRuntimeClient } from "./deviceRuntimeClient.js";

// This computer's page remounts when its device client changes (for example
// while a save refreshes Hermes). Start from the last snapshot so sections never
// go blank; a remote computer already falls back to its synced snapshot.
const lastSnapshots = new Map<string, DeviceRuntimeSnapshot>();

/** One computer's runtime state and download progress, live while a settings page shows it. */
export function useDeviceRuntime(client: DeviceRuntimeClient, onSaved?: () => void) {
  const [snapshot, setSnapshot] = useState<DeviceRuntimeSnapshot | null>(() => (client.local && lastSnapshots.get(client.deviceId)) || null);
  const [downloads, setDownloads] = useState<Partial<Record<DeviceRuntimeDownloadProgress["kind"], DeviceRuntimeDownloadProgress>>>({});
  const [loading, setLoading] = useState(() => !(client.local && lastSnapshots.has(client.deviceId)));
  const fromCache = useRef(client.local && lastSnapshots.has(client.deviceId));
  const [error, setError] = useState("");
  const revision = useRef(0);
  const saved = useRef(onSaved);
  saved.current = onSaved;

  const applyDownload = useCallback((progress: DeviceRuntimeDownloadProgress) => {
    setDownloads(previous => (previous[progress.kind]?.updatedAt ?? "") > progress.updatedAt
      ? previous : { ...previous, [progress.kind]: progress });
  }, []);
  const applySnapshot = useCallback((next: DeviceRuntimeSnapshot) => {
    const seeded = fromCache.current;
    fromCache.current = false;
    setSnapshot(previous => {
      // The cached snapshot only fills the screen until this mount reads its own.
      const kept = previous && !seeded && previous.updatedAt > next.updatedAt ? previous : next;
      if (client.local) lastSnapshots.set(kept.deviceId, kept);
      return kept;
    });
    if (next.activeDownload) applyDownload(next.activeDownload);
    setDownloads(previous => {
      const current = previous.model;
      if (!current || current.phase !== "ready" || !current.model) return previous;
      if (current.updatedAt > next.updatedAt) return previous;
      const models = next.ollama?.models ?? [];
      if (models.includes(current.model)) return previous;
      const { model: _cleared, ...rest } = previous;
      return rest;
    });
  }, [applyDownload, client.local]);
  const refresh = useCallback(async () => {
    const observed = revision.current;
    const next = await client.readSnapshot();
    if (observed !== revision.current) return;
    if (next) applySnapshot(next);
  }, [client, applySnapshot]);
  useEffect(() => {
    let active = true;
    const stop = client.subscribe(event => {
      if (event.kind === "snapshot") {
        revision.current++;
        applySnapshot(event.snapshot);
        setError("");
        setLoading(false);
      } else {
        applyDownload(event.progress);
        if (event.progress.phase === "ready" && event.progress.kind === "model") {
          saved.current?.();
          void refresh().catch(() => undefined);
        }
      }
    });
    void refresh().catch(failure => {
      if (active) setError(String(failure));
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; revision.current++; stop(); };
  }, [client, refresh, applySnapshot, applyDownload]);

  const saveSnapshot = (next: DeviceRuntimeSnapshot) => {
    applySnapshot(next);
    onSaved?.();
  };
  return { snapshot, downloads, loading, error, setError, refresh, saveSnapshot };
}
