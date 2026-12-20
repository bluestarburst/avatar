import type { HarnessAdapter } from "@assistant/adapters/browser";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DeviceRuntimeDownloadProgress, DeviceRuntimeSnapshot } from "@assistant/core/browser";
import { saveComputerModels } from "./builtinModelConfigs.js";
import { type NativeReplicationStore } from "@assistant/core/conversation";
import { DEFAULT_MAX_VRAM_PERCENT, cappedGpuBytes, effectiveMaxVramPercent, type QwenAutoSetupPlan } from "@assistant/core/harness-fleet";
import { LocalInferenceSettings } from "../components/LocalInferenceSettings.js";
import { InferenceHostingSettings } from "../components/InferenceHostingSettings.js";
import { LaunchAtLoginSettings } from "../components/LaunchAtLoginSettings.js";
import { RuntimeInstallationsSettings } from "../components/RuntimeInstallationsSettings.js";
import { SetupActivity } from "../components/SetupActivity.js";
import { Button, Disclosure, SelectControl, SettingsRow, SettingsSection, StatusText } from "../design/index.js";
import type { DeviceRuntimeClient } from "./deviceRuntimeClient.js";
import { LocalEngineCards } from "./LocalEngineCards.js";
import { DeviceMemoryMeter, formatBytes } from "./SettingsDeviceSelector.js";
import { restartOnboarding } from "../onboarding/onboardingPrefs.js";

const VRAM_PERCENTS = [50, 60, 75, 85, 90] as const;
// This computer's page remounts when its device client changes (for example
// while a save refreshes Hermes). Start from the last snapshot so sections never
// go blank; a remote computer already falls back to its synced snapshot.
const lastSnapshots = new Map<string, DeviceRuntimeSnapshot>();
const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

/** GPU memory local models may use on one computer, and what that leaves for other apps. */
export function vramCapSummary(snapshot: Pick<DeviceRuntimeSnapshot, "hardware" | "maxVramPercent">) {
  const percent = effectiveMaxVramPercent(snapshot.maxVramPercent);
  const { hardware } = snapshot;
  const unified = hardware.memoryKind === "unified";
  const total = unified ? hardware.ramBytes : hardware.memoryKind !== "host" ? hardware.vramBytes : null;
  if (!total) return { percent, description: "Local models leave the rest of the GPU memory for other apps.", overheadBytes: null };
  // Matches vram_budget.rs: Ollama must leave this many bytes free.
  const overheadBytes = total - cappedGpuBytes(total, percent);
  return {
    percent,
    overheadBytes,
    description: `Up to ${gb(total - overheadBytes)} of ${gb(total)} ${unified ? "unified memory" : "VRAM"} · ${gb(overheadBytes)} reserved for other apps`,
  };
}

export function ThisComputerSettings({ client, replica, onSaved, onRestartOnboarding }: {
  client: DeviceRuntimeClient;
  replica?: Pick<NativeReplicationStore, "profileTemplates" | "modelConfigs" | "putModelConfig">;
  /** @deprecated Cloud providers moved to Profiles & models. Kept for call-site compatibility. */
  sharedKeys?: unknown;
  onSaved?(): void;
  onRestartOnboarding?(): void;
}) {
  const [snapshot, setSnapshot] = useState<DeviceRuntimeSnapshot | null>(() => (client.local && lastSnapshots.get(client.deviceId)) || null);
  const [downloads, setDownloads] = useState<Partial<Record<DeviceRuntimeDownloadProgress["kind"], DeviceRuntimeDownloadProgress>>>({});
  const [loading, setLoading] = useState(() => !(client.local && lastSnapshots.has(client.deviceId)));
  const fromCache = useRef(client.local && lastSnapshots.has(client.deviceId));
  const [error, setError] = useState("");
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState("");
  const [savingVram, setSavingVram] = useState(false);
  const [vramSaved, setVramSaved] = useState(false);
  const models = useRef<HTMLDivElement>(null);
  const revision = useRef(0);
  const saved = useRef(onSaved);
  saved.current = onSaved;
  const harness = useMemo<Pick<HarnessAdapter, "manageModels">>(() => client.online ? { manageModels: client.manageModels } : {}, [client]);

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
  const setup = snapshot?.setup;
  const component = downloads.component?.phase === "downloading" ? downloads.component : undefined;
  const modelDownload = downloads.model;
  const hardware = snapshot?.hardware;
  const ollama = snapshot?.ollama;
  const engine = snapshot?.engines[0];
  const detail = ollama?.serverReachable
    ? `${ollama.provider === "external" ? "OpenAI-compatible server" : ["Ollama", ollama.version].filter(Boolean).join(" ")} · ${ollama.models.length} models available`
    : engine ? `${engine.name} · ${engine.models.length} models available`
      : ollama?.installed ? "Ollama is installed but not running yet." : "No local model server is running yet.";

  async function retry() {
    setRetrying(true);
    setRetryError("");
    try { await client.retrySetup(); await refresh(); }
    catch (failure) { setRetryError(String(failure)); }
    finally { setRetrying(false); }
  }
  async function saveVramCap(maxVramPercent: number) {
    setSavingVram(true);
    setVramSaved(false);
    setError("");
    try { saveSnapshot(await client.mutate({ maxVramPercent })); setVramSaved(true); }
    catch (failure) { setError(String(failure)); }
    finally { setSavingVram(false); }
  }
  const vram = snapshot ? vramCapSummary(snapshot) : null;
  const ollamaInstallation = snapshot?.installations.find(item => item.runtime === "ollama");
  const externalOllama = Boolean(ollama?.installed && ollama.provider !== "external"
    && ollamaInstallation?.selected?.ownership !== "managed");
  return <>
    {!client.online ? <StatusText role="status">Offline. Showing the last synced state. Changes wait until this device is online.</StatusText> : null}
    {error ? <StatusText role="alert" tone="error">{error}</StatusText> : null}
    <div className="grid min-w-0 gap-8">
      <fieldset disabled={!client.online} className="grid min-w-0 gap-8 border-0 p-0">
        {snapshot ? <StatusText role="status" aria-label="Detected local engine" className="px-1">{detail}</StatusText> : null}
        <section aria-label="Setup status and diagnostics" className="grid gap-2">
          <h2 className="px-1 text-sm font-semibold">Setup status and diagnostics</h2>
          <SetupActivity logs={[]} setup={setup} nativeDiagnostics={client.local} liveRuntimeProgress
            download={component?.component && component.completed != null ? { component: component.component, completed: component.completed, total: component.total ?? undefined } : undefined}
            modelDownload={modelDownload?.model && modelDownload.phase === "downloading" ? { ...modelDownload, model: modelDownload.model } : undefined}
            message={loading ? "Reading setup status…" : setup?.state === "idle" ? "Setup has not started" : setup ? undefined : "Setup status unavailable"}
            onRetry={!snapshot?.canManageRuntimes || setup?.state === "ready" ? undefined : () => void retry()}
            retrying={retrying} retryError={retryError} onConfigureModels={() => models.current?.focus()} />
        </section>
      </fieldset>
      {/* Outside the fieldset so an offline device's cards still expand; each action checks `client.online`. */}
      <LocalEngineCards client={client} runtime={snapshot} download={modelDownload} onSnapshot={saveSnapshot} onChanged={onSaved}
        onAutoSetup={async (plan: QwenAutoSetupPlan) => {
          if (!replica?.putModelConfig) return;
          const locals = plan.steps.map(step => ({
            kind: "local" as const,
            deviceId: client.deviceId,
            engine: step.engine,
            model: step.model,
          }));
          await saveComputerModels(replica, client.deviceId, locals);
        }}
        llamacppAdvanced={<Disclosure title="Advanced">
          <LocalInferenceSettings mode="host" embedded harness={harness} onApplied={onSaved} />
        </Disclosure>} />
      <fieldset disabled={!client.online} className="grid min-w-0 gap-8 border-0 p-0">
        <div ref={models} tabIndex={-1} role="group" aria-label="Local engines" className="sr-only" />
        <SettingsSection title="Hardware" description="RAM, VRAM, and GPU reported by this computer.">
          <SettingsRow title="Memory" description={`RAM ${formatBytes(hardware?.ramBytes ?? null)} · VRAM ${formatBytes(hardware?.vramBytes ?? null)}`} />
          <SettingsRow title="GPU" description={hardware?.gpu ?? "Unavailable"} />
          <SettingsRow title="Max total GPU memory" description={vram?.description ?? "Reading this computer’s GPU memory…"}
            control={<SelectControl label="Max total GPU memory" value={String(vram?.percent ?? DEFAULT_MAX_VRAM_PERCENT)}
              disabled={!client.online || !snapshot || savingVram}
              options={[...new Set<number>([...VRAM_PERCENTS, vram?.percent ?? DEFAULT_MAX_VRAM_PERCENT])].sort((a, b) => a - b)
                .map(percent => ({ id: String(percent), label: percent === DEFAULT_MAX_VRAM_PERCENT ? `${percent}% (Default)` : `${percent}%` }))}
              onChange={value => { const percent = Number(value); if (percent !== vram?.percent) void saveVramCap(percent); }} />} />
          {vramSaved && !externalOllama ? <StatusText role="status" className="px-1">
            Saved. Fit checks use the new limit now; Ollama applies it the next time it starts.
          </StatusText> : null}
          {externalOllama && vram?.overheadBytes ? <StatusText role="note" className="px-1">
            {`Ollama was started outside Avatar, so Avatar keeps each model within this limit by running its extra layers from system RAM. To apply it to the server itself, set OLLAMA_GPU_OVERHEAD=${vram.overheadBytes} and restart it, or choose Avatar-managed Ollama.`}
          </StatusText> : null}
          {snapshot && replica ? <DeviceMemoryMeter deviceId={client.deviceId} view={snapshot} replica={replica} /> : null}
        </SettingsSection>
        {client.local ? <LaunchAtLoginSettings /> : null}
        {client.local ? <InferenceHostingSettings client={client}
          enabled={snapshot?.inferenceHostingEnabled ?? false} /> : null}
        {client.local && onRestartOnboarding ? <SettingsSection title="First-run setup"
          description="Replay the main-window walkthrough for models, voice, sign-in, and the Developer API.">
          <SettingsRow title="Setup walkthrough"
            control={<Button variant="outline" onClick={() => {
              restartOnboarding();
              onRestartOnboarding();
            }}>Run setup again</Button>} />
        </SettingsSection> : null}
        <RuntimeInstallationsSettings client={client} snapshot={snapshot} onSnapshot={saveSnapshot} refresh={refresh} />
      </fieldset>
    </div>
  </>;
}
