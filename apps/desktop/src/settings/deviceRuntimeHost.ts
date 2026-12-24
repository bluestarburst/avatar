import { invoke } from "@tauri-apps/api/core";
import type { DeviceRuntimesHandler, HermesModelsCommand, HermesModelsResult } from "@assistant/adapters/browser";
import {
  deviceRuntimeDownloadProgressSchema, deviceRuntimeSetupSummarySchema, deviceRuntimeSnapshotSchema,
  type DeviceRuntimeDownloadProgress, type DeviceRuntimeEventPayload, type DeviceRuntimeMutation,
  type CharacterState, type DeviceRuntimeSnapshot,
} from "@assistant/core/browser";
import { canonicalJson } from "@assistant/core/conversation";
import type { DesktopHistoryReplication } from "../replicatedHistory/desktopHistoryReplication.js";
import { setupOllamaModel } from "../localModelCatalog.js";
import {
  autoUpdateHermes, deleteOllamaModel, getAssistantSetupStatus, getBackgroundServiceStatus, getOllamaStatus,
  getRuntimeInstallations, isTauriEnvironment, prepareAssistantSetup, selectRuntimeInstallation,
  setBackgroundServiceEnabled, subscribeAssistantSetup, subscribeComponentDownload, subscribeOllamaProgress,
  updateManagedOllama, type NativeSetupStatus,
} from "../tauriBridge.js";
import type { DeviceRuntimeClientEvent } from "./deviceRuntimeClient.js";
import type { DeviceView } from "./deviceSettingsSnapshot.js";
import { desktopModelCatalog } from "../uiState.js";

function setupSummary(status: NativeSetupStatus | null) {
  if (!status) return null;
  const { version: _version, verification: _verification, ...summary } = status;
  const parsed = deviceRuntimeSetupSummarySchema.safeParse(summary);
  if (parsed.success) return parsed.data;
  if (summary.doctor != null) {
    const withoutDoctor = deviceRuntimeSetupSummarySchema.safeParse({ ...summary, doctor: null });
    if (withoutDoctor.success) return withoutDoctor.data;
  }
  const state = status.state === "idle" || status.state === "running" || status.state === "error" || status.state === "ready"
    ? status.state : "idle";
  const automaticModel = Boolean(status.automaticModel);
  const stage = typeof status.stage === "string" ? status.stage.slice(0, 512) : "";
  const fallback = {
    state, stage, message: "Setup diagnostics are unavailable.", model: null,
    automaticModel, completedStages: [], findings: [],
  };
  const parsedFallback = deviceRuntimeSetupSummarySchema.safeParse(fallback);
  return parsedFallback.success ? parsedFallback.data : deviceRuntimeSetupSummarySchema.parse({ ...fallback, stage: "" });
}

type Download = Omit<DeviceRuntimeDownloadProgress, "updatedAt">;
type Listener = (event: DeviceRuntimeClientEvent) => void;

export interface DeviceRuntimeHost extends DeviceRuntimesHandler {
  subscribe(listener: Listener): () => void;
  start(): () => void;
  changed(): void;
  /** Save this computer's character state now, without reading everything else again. */
  characterChanged(): Promise<void>;
}

export function createDeviceRuntimeHost(options: {
  deviceId: string;
  readDeviceView(): Promise<DeviceView>;
  setVoiceModel(model: DeviceView["voiceModel"]): void;
  allowPreparation(): boolean;
  manageModels(command: HermesModelsCommand): Promise<HermesModelsResult>;
  publish(event: DeviceRuntimeEventPayload): Promise<void>;
  replica(): DesktopHistoryReplication | undefined;
  committed(): Promise<void>;
  character?(): CharacterState | undefined;
}): DeviceRuntimeHost {
  const listeners = new Set<Listener>();
  const downloads = new Map<Download["kind"], DeviceRuntimeDownloadProgress>();
  const pending = new Map<Download["kind"], ReturnType<typeof setTimeout>>();
  const lastPublished = new Map<Download["kind"], number>();
  let live = false;
  let changeTimer: ReturnType<typeof setTimeout> | undefined;
  let syncing = Promise.resolve();
  let lastBroadcast: string | undefined;
  let lastSnapshot: DeviceRuntimeSnapshot | undefined;
  let modelJob: string | undefined;
  let retrying = false;
  let observedSetup: NativeSetupStatus | null = null;
  let cachedNativeCapabilities: { arch?: string; gpu?: string } | null | undefined;
  type HostFacts = { gpu?: string; osVersion?: string; gpuDriver?: string };
  let cachedHostFacts: HostFacts | undefined;
  // Memory and GPU come from Hermes' model catalog, which can be slow or fail
  // while a settings change restarts Hermes. Keep the last reading instead of
  // publishing a snapshot with the hardware blanked out.
  let knownHardware: Partial<DeviceView["hardware"]> = {};
  let writes = Promise.resolve();
  const reportFailure = (error?: unknown) => console.warn("[Assistant] Could not sync device runtimes.", error);
  const publish = (event: DeviceRuntimeEventPayload) => void options.publish(event).catch(reportFailure);
  const notify = (event: DeviceRuntimeClientEvent) => listeners.forEach(listener => listener(event));
  const activeDownload = () => downloads.get("model") ?? downloads.get("component");

  async function readNativeCapabilities(): Promise<{ arch?: string; gpu?: string } | null> {
    if (cachedNativeCapabilities !== undefined) return cachedNativeCapabilities;
    try {
      const raw = await invoke<{ arch?: unknown; gpu?: unknown } | null>("assistant_desktop_device_capabilities");
      if (!raw || typeof raw !== "object") {
        cachedNativeCapabilities = null;
        return null;
      }
      const arch = typeof raw.arch === "string" && raw.arch.trim() ? raw.arch.trim().slice(0, 32) : undefined;
      const gpu = typeof raw.gpu === "string" && raw.gpu.trim() && raw.gpu.trim().toLowerCase() !== "unknown"
        ? raw.gpu.trim().slice(0, 160)
        : undefined;
      cachedNativeCapabilities = { ...(arch ? { arch } : {}), ...(gpu ? { gpu } : {}) };
      return cachedNativeCapabilities;
    } catch {
      return null;
    }
  }

  /** Chip name, OS version and NVIDIA driver: the facts engine support depends on. */
  async function readHostFacts(): Promise<HostFacts> {
    if (cachedHostFacts) return cachedHostFacts;
    try {
      const raw = await invoke<Record<string, unknown> | null>("assistant_desktop_host_facts");
      const text = (value: unknown, max: number) =>
        typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
      const gpu = text(raw?.gpu, 160);
      const osVersion = text(raw?.osVersion, 64);
      const gpuDriver = text(raw?.gpuDriver, 96);
      cachedHostFacts = { ...(gpu ? { gpu } : {}), ...(osVersion ? { osVersion } : {}), ...(gpuDriver ? { gpuDriver } : {}) };
    } catch {
      return {};
    }
    return cachedHostFacts;
  }

  async function read(): Promise<DeviceRuntimeSnapshot> {
    const native = isTauriEnvironment();
    const [view, ollama, installations, backgroundService, setup, keepModelReady, inferenceHosting, hostFacts] = await Promise.all([
      options.readDeviceView(),
      native ? getOllamaStatus() : null,
      native ? getRuntimeInstallations() : null,
      native ? getBackgroundServiceStatus() : null,
      native ? observedSetup ?? getAssistantSetupStatus() : null,
      native ? invoke<boolean>("assistant_desktop_ollama_residency") : false,
      native ? invoke<{ settings: { enabled: boolean } }>("assistant_desktop_inference_hosting_status").then(status => status.settings.enabled).catch(() => false) : false,
      native ? readHostFacts() : ({} as HostFacts),
    ]);
    const nativeCaps = native && (!view.hardware.arch || view.hardware.gpu == null)
      ? await readNativeCapabilities()
      : null;
    const arch = view.hardware.arch ?? nativeCaps?.arch;
    // Hermes reports "Apple Silicon" for a Mac; the chip name is what engine support depends on.
    const viewGpu = view.hardware.gpu === "Apple Silicon" ? null : view.hardware.gpu;
    const gpu = viewGpu ?? hostFacts.gpu ?? nativeCaps?.gpu ?? view.hardware.gpu ?? knownHardware.gpu ?? null;
    const ramBytes = view.hardware.ramBytes
      ?? (ollama?.systemMemoryGb != null ? Math.round(ollama.systemMemoryGb * 1024 ** 3) : null)
      ?? knownHardware.ramBytes ?? null;
    const vramBytes = view.hardware.vramBytes ?? knownHardware.vramBytes ?? null;
    const memoryKind = view.hardware.memoryKind ?? knownHardware.memoryKind;
    knownHardware = {
      ...(ramBytes != null ? { ramBytes } : {}), ...(vramBytes != null ? { vramBytes } : {}),
      ...(gpu ? { gpu } : {}), ...(memoryKind ? { memoryKind } : {}),
    };
    return deviceRuntimeSnapshotSchema.parse({
      ...view,
      hardware: {
        ...view.hardware,
        ramBytes,
        vramBytes,
        gpu,
        ...(memoryKind ? { memoryKind } : {}),
        ...(arch ? { arch } : {}),
        ...(hostFacts.osVersion ? { osVersion: hostFacts.osVersion } : {}),
        ...(hostFacts.gpuDriver ? { gpuDriver: hostFacts.gpuDriver } : {}),
      },
      deviceId: options.deviceId, updatedAt: new Date().toISOString(),
      engines: view.engines.map(engine => {
        let endpoint = "";
        try {
          const url = new URL(engine.endpoint);
          if (["http:", "https:"].includes(url.protocol)) endpoint = url.origin;
        } catch { /* Hermes may report a connection without an endpoint. */ }
        return { ...engine, endpoint };
      }),
      ollama: ollama && { ...ollama, provider: ollama.provider ?? "ollama", models: ollama.models.slice(0, 64) },
      installations: installations ?? [], backgroundService, setup: setupSummary(setup), keepModelReady,
      inferenceHostingEnabled: inferenceHosting,
      canManageRuntimes: native && options.allowPreparation(), activeDownload: activeDownload() ?? null,
    });
  }

  async function persistAndBroadcast(snapshot: DeviceRuntimeSnapshot) {
    lastSnapshot = snapshot;
    const { activeDownload: _download, ...settings } = snapshot;
    const fingerprint = ({ updatedAt: _time, ...value }: typeof settings & { character?: CharacterState }) => canonicalJson(JSON.parse(JSON.stringify(value)));
    const current = fingerprint(settings);
    if (current !== lastBroadcast) {
      lastBroadcast = current;
      notify({ kind: "snapshot", snapshot });
      await options.publish({ event: "device.runtimes.changed", payload: snapshot }).catch(reportFailure);
    }
    const replica = options.replica();
    if (!replica) return;
    const previous = (await replica.store.deviceRuntimeStates()).find(row => row.deviceId === options.deviceId);
    // Before she is placed after a launch, the last saved state still stands.
    const character = options.character?.() ?? previous?.snapshot.character;
    const saved = { ...settings, ...(character ? { character } : {}) };
    if (options.replica() !== replica || (previous && fingerprint(previous.snapshot) === fingerprint(saved))) return;
    await replica.store.putDeviceRuntimeState(saved);
    replica.notifyChanged();
    await options.committed();
  }

  async function sync() {
    if (!live) return;
    const snapshot = await read();
    if (!live) return;
    await persistAndBroadcast(snapshot);
  }

  function characterChanged() {
    if (!live) return Promise.resolve();
    const saving = syncing.then(async () => {
      if (!lastSnapshot) return sync();
      await persistAndBroadcast({ ...lastSnapshot, updatedAt: new Date().toISOString() });
    });
    syncing = saving.catch(reportFailure);
    return saving;
  }

  function changed() {
    if (!live) return;
    clearTimeout(changeTimer);
    changeTimer = setTimeout(() => { syncing = syncing.then(sync).catch(reportFailure); }, 250);
  }

  function progress(input: Download) {
    if (!live) return;
    const parsed = deviceRuntimeDownloadProgressSchema.safeParse({ ...input, updatedAt: new Date().toISOString() });
    if (!parsed.success) return;
    const value = parsed.data;
    const previous = downloads.get(value.kind);
    downloads.set(value.kind, value);
    const terminal = value.phase === "ready" || value.phase === "error";
    const flush = () => {
      pending.delete(value.kind);
      lastPublished.set(value.kind, Date.now());
      notify({ kind: "download", progress: value });
      publish({ event: "device.download.progress", payload: value });
    };
    clearTimeout(pending.get(value.kind));
    const delay = 250 - (Date.now() - (lastPublished.get(value.kind) ?? 0));
    if (terminal || previous?.phase !== value.phase || previous?.model !== value.model
      || previous?.component !== value.component || delay <= 0) flush();
    else pending.set(value.kind, setTimeout(flush, delay));
    if (terminal) {
      downloads.delete(value.kind);
      changed();
    }
  }

  function start() {
    live = true;
    let active = true;
    const stops: Array<() => void> = [];
    const register = (registration: Promise<() => void>) => void registration.then(stop => {
      if (active) stops.push(stop); else stop();
    }).catch(reportFailure);
    register(subscribeOllamaProgress(value => {
      const done = value.status === "success";
      progress({ ...value, kind: "model",
        phase: done && modelJob === value.model ? "verifying" : done ? "ready" : "downloading",
      });
    }));
    register(subscribeComponentDownload(value => progress({
      ...value, kind: "component", phase: "downloading", status: "Downloading component…",
    })));
    register(subscribeAssistantSetup(value => {
      observedSetup = value;
      for (const [kind, current] of downloads) {
        if (kind === "model" && modelJob) continue;
        if (value.state === "error" || value.state === "ready"
          || (value.state === "running" && value.stage !== (kind === "component" ? "components" : "model"))) {
          progress({ ...current, phase: value.state === "error" ? "error" : "ready",
            status: value.state === "error" ? "Setup paused." : "Download complete." });
        }
      }
      changed();
    }));
    changed();
    return () => {
      live = active = false;
      stops.forEach(stop => stop());
      clearTimeout(changeTimer);
      pending.forEach(timer => clearTimeout(timer));
      pending.clear();
      downloads.clear();
      lastBroadcast = undefined;
    };
  }

  function write<T>(operation: () => Promise<T>): Promise<T> {
    const result = writes.then(operation).finally(changed);
    writes = result.then(() => undefined, () => undefined);
    return result;
  }
  function requirePreparation() {
    if (!isTauriEnvironment() || !options.allowPreparation()) throw new Error("Runtime preparation is unavailable on this computer.");
  }
  return {
    read, start, changed, characterChanged,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    mutate(patch: DeviceRuntimeMutation) {
      return write(async () => {
        if (patch.selectInstallation || patch.backgroundServiceEnabled !== undefined) requirePreparation();
        if (patch.selectInstallation) {
          const { runtime, selection } = patch.selectInstallation;
          const installed = (await getRuntimeInstallations())?.find(item => item.runtime === runtime);
          const offered = installed?.candidates.some(candidate => candidate.ownership === selection.ownership
            && (candidate.ownership === "managed" || (selection.ownership === "existing" && candidate.executable === selection.executable)));
          if (!offered) throw new Error("Choose an installation reported by this computer.");
          await selectRuntimeInstallation(runtime, selection);
        }
        if (patch.backgroundServiceEnabled !== undefined) await setBackgroundServiceEnabled(patch.backgroundServiceEnabled);
        if (patch.keepModelReady !== undefined) await invoke<boolean>("assistant_desktop_ollama_residency", { enabled: patch.keepModelReady });
        if (patch.maxVramPercent !== undefined) {
          if (!isTauriEnvironment()) throw new Error("GPU memory limits are unavailable on this computer.");
          await invoke("assistant_desktop_vram_budget", { maxVramPercent: patch.maxVramPercent });
        }
        if (patch.voiceModel) options.setVoiceModel(patch.voiceModel);
        if (patch.inferenceHostingEnabled !== undefined) {
          await invoke("assistant_desktop_inference_hosting_configure", {
            settings: { enabled: patch.inferenceHostingEnabled },
          });
        }
        return read();
      });
    },
    async setupModel(model) {
      requirePreparation();
      if (!desktopModelCatalog.some(item => item.id === model)) {
        throw new Error("Choose a model from the Ollama setup list.");
      }
      if (modelJob || retrying || downloads.has("model")) return { started: false, alreadyRunning: true, model };
      modelJob = model;
      void setupOllamaModel(model, status => progress({
        kind: "model", model, status,
        phase: status.startsWith("Checking that") || status.startsWith("Verifying") ? "verifying"
          : status.startsWith("Downloading") ? "downloading" : "starting",
      })).then(() => {
        progress({ kind: "model", model, phase: "ready", status: "Ready in Model configs." });
      }, () => {
        progress({ kind: "model", model, phase: "error", status: "Model setup failed. Check the runtime and retry." });
      }).finally(() => { modelJob = undefined; changed(); });
      return { started: true, model };
    },
    removeModel(model) {
      return write(async () => {
        requirePreparation();
        const trimmed = model.trim();
        if (!trimmed) throw new Error("Choose a valid Ollama model to remove.");
        if (modelJob === trimmed) throw new Error("Wait for model setup to finish before removing this model.");
        const result = await deleteOllamaModel(trimmed);
        if (!result) throw new Error("Ollama model removal is unavailable on this computer.");
        const currentDownload = downloads.get("model");
        if (currentDownload?.model === trimmed) {
          clearTimeout(pending.get("model"));
          pending.delete("model");
          downloads.delete("model");
        }
        const snapshot = await read();
        clearTimeout(changeTimer);
        const syncStep = syncing.then(() => persistAndBroadcast(snapshot)).catch(reportFailure);
        syncing = syncStep;
        await syncStep;
        return { removed: result.removed, snapshot };
      });
    },
    async retrySetup() {
      requirePreparation();
      if (retrying || modelJob) return { started: false };
      retrying = true;
      let started = false;
      try {
        const current = await getAssistantSetupStatus();
        if (current?.state === "running") return { started, setup: setupSummary(current) ?? undefined };
        started = true;
        void prepareAssistantSetup().then(status => {
          if (status) observedSetup = status;
        }, () => {
          if (current) observedSetup = { ...current, state: "error", message: "Setup could not resume." };
        }).finally(() => { retrying = false; changed(); });
        return { started, setup: setupSummary(current) ?? undefined };
      } finally {
        if (!started) retrying = false;
      }
    },
    updateManaged() {
      return write(async () => {
        requirePreparation();
        const managed = (await getRuntimeInstallations() ?? []).filter(item => item.selected?.ownership === "managed");
        const results: string[] = [];
        for (const { runtime } of managed) {
          try {
            if (runtime === "ollama") {
              results.push(await updateManagedOllama() ?? "Ollama update is unavailable.");
              continue;
            }
            if (runtime === "opencode") {
              const message = await invoke<string>("assistant_desktop_managed_opencode_update");
              results.push(message ?? "OpenCode update is unavailable.");
              continue;
            }
            const result = await autoUpdateHermes();
            const versions = [
              result?.currentVersion && `installed ${result.currentVersion}`,
              result?.latestVersion && `stable ${result.latestVersion}`,
            ].filter(Boolean).join(", ");
            results.push(result ? `${result.message}${versions ? ` (${versions})` : ""}` : "Hermes update is unavailable.");
          } catch {
            results.push(runtime === "hermes" ? "Hermes update failed." : "Ollama update failed.");
          }
        }
        return { message: results.join("\n").slice(0, 512) || "No managed runtimes are selected.", snapshot: await read() };
      });
    },
    async manageModels(command) {
      try { return await options.manageModels(command); }
      finally {
        if (!["status", "local_runtime_status", "strata_status", "local_engines_list", "local_engine_probe"].includes(command.operation)) changed();
      }
    },
  };
}
