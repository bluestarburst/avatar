import { useState } from "react";
import type { DeviceRuntimeSnapshot } from "@assistant/core/browser";
import { type NativeReplicationStore } from "@assistant/core/conversation";
import { DEFAULT_MAX_VRAM_PERCENT, cappedGpuBytes, effectiveMaxVramPercent } from "@assistant/core/harness-fleet";
import { FileSearchSettings } from "../components/FileSearchSettings.js";
import { InferenceHostingSettings } from "../components/InferenceHostingSettings.js";
import { LaunchAtLoginSettings } from "../components/LaunchAtLoginSettings.js";
import { RuntimeInstallationsSettings } from "../components/RuntimeInstallationsSettings.js";
import { SetupActivity } from "../components/SetupActivity.js";
import { Button, SelectControl, SettingsRow, SettingsSection, StatusText } from "../design/index.js";
import type { DeviceRuntimeClient } from "./deviceRuntimeClient.js";
import { OpenCodeSettings } from "./OpenCodeSettings.js";
import { useDeviceRuntime } from "./useDeviceRuntime.js";
import { DeviceMemoryMeter, formatBytes } from "./SettingsDeviceSelector.js";
import { restartOnboarding } from "../onboarding/onboardingPrefs.js";

const VRAM_PERCENTS = [50, 60, 75, 85, 90] as const;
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

export function ThisComputerSettings({ client, replica, onSaved, onOpenProviders, onRestartOnboarding }: {
  client: DeviceRuntimeClient;
  replica?: Pick<NativeReplicationStore, "profileTemplates" | "modelConfigs">;
  onSaved?(): void;
  onOpenProviders?(): void;
  onRestartOnboarding?(): void;
}) {
  const { snapshot, downloads, loading, error, setError, refresh, saveSnapshot } = useDeviceRuntime(client, onSaved);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState("");
  const [savingVram, setSavingVram] = useState(false);
  const [vramSaved, setVramSaved] = useState(false);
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
            retrying={retrying} retryError={retryError} onConfigureModels={onOpenProviders} />
        </section>
      </fieldset>
      <fieldset disabled={!client.online} className="grid min-w-0 gap-8 border-0 p-0">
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
        <OpenCodeSettings client={client} runtime={snapshot} onSnapshot={saveSnapshot} />
        {client.local ? <FileSearchSettings /> : null}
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
