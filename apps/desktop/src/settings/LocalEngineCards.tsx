import { Collapsible } from "@base-ui/react/collapsible";
import { ChevronRight } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import {
  LlamacppEngineAdapter,
  type HermesCustomLocalEngineKind,
  type HermesCustomLocalEngineProbe,
  type HermesCustomLocalEngineStatus,
  type HermesLocalHostSummary,
  type HermesStrataStatus,
} from "@assistant/adapters/browser";
import type { DeviceRuntimeDownloadProgress, DeviceRuntimeSnapshot } from "@assistant/core/browser";
import {
  CURATED_MODEL_FAMILIES, LOCAL_ENGINE_PRESET_DEFAULTS, avatarLlamaEngineSnapshot, customLocalEngineSnapshot,
  describeLocalModelDefault, describeQwenAutoSetup, loadOptionsFromRecommendation,
  recommendLocalModel, resolveLocalModelDefault, strataBuild, strataEngineSnapshot,
  type EngineJob, type EngineSnapshot, type LocalHardware, type LocalModelDefault, type LocalModelDefaultOverride,
  type ModelFamily, type ModelVariant, type QwenAutoSetupPlan,
} from "@assistant/core/harness-fleet";
import {
  avatarLlamaStatus, canRunAvatarLlama, downloadAvatarLlama, loadAvatarLlama, removeAvatarLlama, setUpAvatarLlama,
} from "./avatarLlamaSetup.js";
import { loadStrata, managedStrataStatus, planLocalSetup, removeStrata, setUpStrata, startStrataPrimary } from "./strataSetup.js";
import { readAvatarLlamaDefault, writeAvatarLlamaDefault } from "./avatarLlamaDefaults.js";
import { Badge, Button, Input, SelectControl, SettingsGroup, StatusText, ToggleField, cn } from "../design/index.js";
import { ollamaInventorySnapshot } from "../localModelCatalog.js";
import { invoke } from "@tauri-apps/api/core";
import { fastLlama, listOllamaModelDetails, type FastLlamaStatus, type ManagedStrataStatus, type NativeOllamaModelDetail } from "../tauriBridge.js";
import type { DeviceRuntimeClient } from "./deviceRuntimeClient.js";
import {
  contextRange, defaultVariant, familiesByProvider, formatSize, variantView, withSetupProgress, type VariantView,
} from "./engineCards.js";

const CONTEXT_OPTIONS = [
  { id: "65536", label: "64K" },
  { id: "131072", label: "128K" },
  { id: "262144", label: "256K" },
];
const KV_OPTIONS = [
  { id: "q8_0", label: "q8_0 KV" },
  { id: "q4_0", label: "q4_0 KV" },
];
const DRAFT_OPTIONS = [
  { id: "off", label: "Draft off" },
  { id: "2", label: "MTP draft 2 (Auto)" },
  { id: "3", label: "MTP draft 3 (Auto)" },
  { id: "4", label: "MTP draft 4 (Auto)" },
];

function hardwareFromSources(host?: HermesLocalHostSummary, runtime?: DeviceRuntimeSnapshot | null): LocalHardware | undefined {
  if (host) {
    return {
      memoryKind: (host.memoryKind === "dedicated" || host.memoryKind === "unified" ? host.memoryKind : "host"),
      gpuMemoryBytes: host.totalVramBytes,
      totalMemoryBytes: host.totalRamBytes,
    };
  }
  const hw = runtime?.hardware;
  if (!hw?.ramBytes) return undefined;
  return {
    memoryKind: (hw.memoryKind === "dedicated" || hw.memoryKind === "unified" ? hw.memoryKind : "host"),
    gpuMemoryBytes: hw.vramBytes ?? undefined,
    totalMemoryBytes: hw.ramBytes,
  };
}

/** How often a running llama.cpp job's progress is read while its card shows it. */
const JOB_PROGRESS_MS = 1500;

interface EngineActions {
  download?(variantId: string): Promise<void>;
  remove?(variantId: string): Promise<void>;
  pause?(jobId: string): Promise<void>;
  resume?(jobId: string): Promise<void>;
  /** Activate an installed variant for profiles (llama.cpp). */
  load?(variantId: string): Promise<void>;
  /** Whether the actions apply to a variant; every one when absent. */
  manages?(variantId: string): boolean;
  /** Install or Update in the card header. */
  header?: { label: string; run(): Promise<void> };
}

/** One collapsible card per local engine on the selected device. */
export function LocalEngineCards({ client, runtime, download, onSnapshot, onChanged, onAutoSetup, llamacppAdvanced }: {
  client: DeviceRuntimeClient;
  runtime: DeviceRuntimeSnapshot | null;
  download?: DeviceRuntimeDownloadProgress;
  onSnapshot(snapshot: DeviceRuntimeSnapshot): void;
  onChanged?(): void;
  /** After Auto set up stages the Qwen ladder (for Dynamic model configs). */
  onAutoSetup?(plan: QwenAutoSetupPlan): void | Promise<void>;
  llamacppAdvanced?: ReactNode;
}) {
  const [host, setHost] = useState<HermesLocalHostSummary>();
  const [autoBusy, setAutoBusy] = useState(false);
  const [autoMessage, setAutoMessage] = useState("");
  const [autoError, setAutoError] = useState("");
  const [defaultsRevision, setDefaultsRevision] = useState(0);
  const hardware = useMemo(() => hardwareFromSources(host, runtime), [host, runtime]);
  const stockRecommendation = useMemo(() => hardware ? recommendLocalModel(hardware) : undefined, [hardware]);
  const recommendation = useMemo(() => {
    if (!hardware || !stockRecommendation) return undefined;
    void defaultsRevision;
    return resolveLocalModelDefault(hardware, readAvatarLlamaDefault(stockRecommendation.tier));
  }, [hardware, stockRecommendation, defaultsRevision]);
  const [strata, setStrata] = useState<ManagedStrataStatus>();
  const reloadStrata = useCallback(async () => { if (client.local) setStrata(await managedStrataStatus()); }, [client.local]);
  useEffect(() => { void reloadStrata(); }, [reloadStrata]);
  const autoPlan = useMemo(() => hardware ? planLocalSetup(hardware, client, strata) : undefined, [hardware, client, strata]);
  const llamacppRef = useRef<{
    download(variantId: string): Promise<void>;
    load(variantId: string): Promise<void>;
    ensureEngine(): Promise<void>;
    installed(model: string): boolean;
  } | null>(null);

  async function runAutoSetup() {
    if (!autoPlan || !hardware || autoBusy || !client.online) return;
    setAutoBusy(true);
    setAutoError("");
    setAutoMessage(`Setting up ${describeQwenAutoSetup(autoPlan)}…`);
    try {
      const { plan, strataError } = await startStrataPrimary({ plan: autoPlan, hardware, client, onProgress: setAutoMessage });
      const actions = llamacppRef.current;
      const needsHermes = plan.steps.some((step) => step.engine === "llamacpp");
      if (needsHermes) {
        if (!actions) throw new Error("Hermes built-in status is still loading.");
        await actions.ensureEngine();
      }
      for (const step of plan.steps) {
        if (step.engine === "strata") continue;
        setAutoMessage(`Downloading ${step.label}…`);
        if (step.engine === "avatar-llama") {
          // Download only; the primary is served after the ladder finishes so backups do not replace it.
          await downloadAvatarLlama(step.model, setAutoMessage);
        } else if (step.engine === "llamacpp") {
          if (!actions!.installed(step.model)) await actions!.download(step.model);
        } else {
          const already = runtime?.ollama?.models.includes(step.model);
          if (!already) {
            const result = await client.setupModel(step.model);
            if (result.snapshot) onSnapshot(result.snapshot);
            if (result.alreadyRunning) throw new Error("Another model download is already running on this device.");
          }
        }
      }
      const primary = plan.steps.find((step) => step.role === "primary") ?? plan.steps[0]!;
      const launch = recommendation ?? plan.recommendation;
      if (primary.engine === "avatar-llama") {
        setAutoMessage(`Loading ${primary.label}…`);
        await loadAvatarLlama(primary.model, launch);
      } else if (primary.engine === "llamacpp") {
        setAutoMessage(`Loading ${primary.label}…`);
        await actions!.load(primary.model);
      }
      await onAutoSetup?.(plan);
      onChanged?.();
      setAutoMessage(`Auto set up ready: ${describeQwenAutoSetup(plan)}${strataError ? ` on Avatar llama.cpp, because Strata did not start (${strataError})` : ""}. Dynamic mode will fall back to smaller Qwen backups when memory is tight.`);
    } catch (failure) {
      setAutoError(failure instanceof Error ? failure.message : String(failure));
      setAutoMessage("");
    } finally {
      setAutoBusy(false);
      void reloadStrata();
    }
  }

  return <section aria-label="Local engines" className="grid min-w-0 gap-2.5">
    <header className="grid gap-2 px-1">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="grid min-w-0 gap-0.5">
          <h2 className="text-base font-semibold leading-6 text-foreground">Local engines</h2>
          <p className="text-xs text-muted-foreground">
            Auto set up picks the best Qwen models for this computer: a powerful primary on Strata where the graphics card supports it, and Avatar llama.cpp for smaller backups and other hardware. Hermes built-in remains for other computers and its Advanced path. Other families stay available for manual download or Avatar chat.
          </p>
        </div>
        {autoPlan ? <Button size="sm" disabled={!client.online || autoBusy}
          onClick={() => void runAutoSetup()}
          aria-label={`Auto set up ${describeQwenAutoSetup(autoPlan)}`}>
          {autoBusy ? "Setting up…" : "Auto set up"}
        </Button> : null}
      </div>
      {autoPlan && !autoBusy && !autoMessage ? <p role="note" className="text-xs text-muted-foreground">
        Plan: {describeQwenAutoSetup(autoPlan)}
        {autoPlan.steps.filter((step) => step.role === "backup").length
          ? ` · ${autoPlan.steps.filter((step) => step.role === "backup").map((step) => step.label).join(", ")} when memory is tight`
          : ""}
      </p> : null}
      {autoMessage ? <StatusText role="status">{autoMessage}</StatusText> : null}
      {autoError ? <StatusText role="alert" tone="error">{autoError}</StatusText> : null}
    </header>
    <StrataCard client={client} hardware={hardware} managed={strata} onManagedChanged={reloadStrata} onChanged={onChanged}
      recommendation={autoPlan?.steps[0]?.engine === "strata" ? autoPlan.recommendation : undefined} />
    <AvatarLlamaCard client={client} onChanged={onChanged} recommendation={recommendation}
      defaultEngine={autoPlan?.steps[0]?.engine === "avatar-llama"}
      stockRecommendation={stockRecommendation} onDefaultsChanged={() => setDefaultsRevision((n) => n + 1)} />
    <OllamaCard client={client} runtime={runtime} download={download} onSnapshot={onSnapshot} onChanged={onChanged} recommendation={recommendation} />
    <LlamacppCard client={client} onChanged={onChanged} onHost={setHost} recommendation={recommendation}
      apiRef={llamacppRef}>{llamacppAdvanced}</LlamacppCard>
    <OpenCodeCard client={client} runtime={runtime} onSnapshot={onSnapshot} />
    <CustomLocalEnginesSection client={client} onChanged={onChanged} />
  </section>;
}

function OllamaCard({ client, runtime, download, onSnapshot, onChanged, recommendation }: {
  client: DeviceRuntimeClient;
  runtime: DeviceRuntimeSnapshot | null;
  download?: DeviceRuntimeDownloadProgress;
  onSnapshot(snapshot: DeviceRuntimeSnapshot): void;
  onChanged?(): void;
  recommendation?: LocalModelDefault;
}) {
  const inventory = runtime?.ollama;
  const external = inventory?.provider === "external";
  const [details, setDetails] = useState<NativeOllamaModelDetail[]>([]);
  const installedKey = inventory?.models.join("\n") ?? "";
  // `/api/show` is only reachable on this computer; another device's card uses its inventory alone.
  useEffect(() => {
    if (!client.local || !installedKey) return;
    let active = true;
    void listOllamaModelDetails().then(next => { if (active) setDetails(next); }).catch(() => undefined);
    return () => { active = false; };
  }, [client.local, installedKey]);
  const snapshot = useMemo(() => inventory && !external
    ? withSetupProgress(ollamaInventorySnapshot(inventory, details), download?.kind === "model" ? download : undefined)
    : undefined, [inventory, external, details, download]);
  const managed = runtime?.installations?.find(item => item.runtime === "ollama")?.selected?.ownership === "managed";
  const endpoint = runtime?.engines?.find(engine => engine.kind === "ollama")?.endpoint;
  const actions: EngineActions = {
    async download(variantId) {
      const result = await client.setupModel(variantId);
      if (result.snapshot) onSnapshot(result.snapshot);
      if (result.alreadyRunning) throw new Error("Another model download is already running on this device.");
    },
    async remove(variantId) {
      onSnapshot((await client.removeModel(variantId)).snapshot);
      onChanged?.();
    },
    header: !inventory || external ? undefined : !inventory.installed
      ? { label: "Install", async run() { await client.retrySetup(); } }
      : managed ? { label: "Update", async run() {
        const result = await client.updateManaged();
        if (result.snapshot) onSnapshot(result.snapshot);
      } } : undefined,
  };
  return <EngineCard title="Ollama" snapshot={snapshot} endpoint={endpoint} actions={actions} providerFallback="Ollama library"
    recommendation={recommendation}
    disabled={!client.online || !runtime?.canManageRuntimes}
    note={!runtime ? "Reading this device…" : external ? "This device uses an external model server. Manage its models on that server."
      : !inventory ? "Ollama is not available on this device." : undefined}>
    {inventory && !external ? <ToggleField label="Keep the model ready" selected={runtime?.keepModelReady ?? false}
      disabled={!client.online || !runtime}
      onChange={value => void client.mutate({ keepModelReady: value }).then(onSnapshot).catch(() => undefined)}
      description="Load Avatar’s Ollama model at launch and keep it in memory. When off, Ollama releases the model after 10 idle minutes." /> : null}
  </EngineCard>;
}

function OpenCodeCard({ client, runtime, onSnapshot }: {
  client: DeviceRuntimeClient;
  runtime: DeviceRuntimeSnapshot | null;
  onSnapshot(snapshot: DeviceRuntimeSnapshot): void;
}) {
  const installation = runtime?.installations?.find(item => item.runtime === "opencode");
  const managed = installation?.selected?.ownership === "managed";
  const [status, setStatus] = useState<{ installed: boolean; version?: string | null; acpReady?: boolean } | null>(null);
  useEffect(() => {
    if (!client.local) return;
    void Promise.resolve(invoke<{ installed: boolean; version?: string | null; acpReady: boolean }>("assistant_desktop_opencode_status"))
      .then(setStatus).catch(() => setStatus(null));
  }, [client.local, installation?.selected]);
  const actions: EngineActions = {
    header: !installation?.selected && client.local ? {
      label: "Install",
      async run() {
        await invoke("assistant_desktop_managed_opencode_update").catch(() => undefined);
        const next = await client.mutate({ selectInstallation: { runtime: "opencode", selection: { ownership: "managed" } } });
        onSnapshot(next);
      },
    } : managed ? {
      label: "Update",
      async run() {
        await invoke("assistant_desktop_managed_opencode_update");
        onSnapshot(await client.readSnapshot() ?? nextSnapshot(runtime));
      },
    } : undefined,
  };
  return <EngineCard title="OpenCode" snapshot={undefined} actions={actions} providerFallback="OpenCode"
    disabled={!client.online || !runtime?.canManageRuntimes}
    note={status?.installed
      ? `OpenCode ${status.version ?? ""}${status.acpReady ? " · ACP qualified for Builder" : " · install the managed version for Builder ACP"}`.trim()
      : "Optional coding runtime for the Builder profile. When installed, Builder prefers OpenCode ACP over Hermes ACP."} />;
}

function nextSnapshot(runtime: DeviceRuntimeSnapshot | null): DeviceRuntimeSnapshot {
  if (!runtime) throw new Error("Runtime snapshot unavailable.");
  return runtime;
}

function LlamacppCard({ client, onChanged, onHost, recommendation, apiRef, children }: {
  client: DeviceRuntimeClient;
  onChanged?(): void;
  onHost?(host: HermesLocalHostSummary): void;
  recommendation?: LocalModelDefault;
  apiRef?: MutableRefObject<{
    download(variantId: string): Promise<void>;
    load(variantId: string): Promise<void>;
    ensureEngine(): Promise<void>;
    installed(model: string): boolean;
  } | null>;
  children?: ReactNode;
}) {
  const adapter = useMemo(() => new LlamacppEngineAdapter(command => client.manageModels(command)), [client]);
  const [snapshot, setSnapshot] = useState<EngineSnapshot>();
  const [error, setError] = useState("");
  const hostChanged = useRef(onHost);
  hostChanged.current = onHost;
  const recommendationRef = useRef(recommendation);
  recommendationRef.current = recommendation;
  const reload = useCallback(async () => {
    try {
      const read = await adapter.read();
      setSnapshot(read.snapshot);
      if (read.host) hostChanged.current?.(read.host);
      setError("");
      return read.snapshot;
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); return undefined; }
  }, [adapter]);
  useEffect(() => { if (client.online) void reload(); }, [client.online, reload]);

  // Hermes has no progress events, so a job the card shows is read until it stops running.
  const running = (snapshot?.jobs ?? []).filter(job => job.state === "running" || job.state === "queued").map(job => job.jobId).join("\n");
  const [reads, setReads] = useState(0);
  const changed = useRef(onChanged);
  changed.current = onChanged;
  useEffect(() => {
    if (!running) return;
    let active = true;
    const timer = setTimeout(() => void Promise.all(running.split("\n").map(jobId => adapter.job(jobId).catch(() => undefined)))
      .then(async jobs => {
        if (!active) return;
        const known = jobs.filter((job): job is EngineJob => Boolean(job));
        if (known.some(job => job.state !== "running" && job.state !== "queued")) {
          await reload();
          changed.current?.();
          return;
        }
        setSnapshot(current => current && { ...current, jobs: mergeJobs(current.jobs, known) });
        setReads(count => count + 1);
      }), JOB_PROGRESS_MS);
    return () => { active = false; clearTimeout(timer); };
  }, [adapter, running, reload, reads]);

  const track = (job: EngineJob | undefined) => {
    if (job) setSnapshot(current => current && { ...current, jobs: mergeJobs(current.jobs, [job]) });
  };

  const waitForJob = useCallback(async (job: EngineJob) => {
    let current = job;
    track(current);
    while (current.state === "running" || current.state === "queued") {
      await new Promise((resolve) => window.setTimeout(resolve, JOB_PROGRESS_MS));
      current = await adapter.job(current.jobId);
      track(current);
    }
    if (current.state === "failed") throw new Error(current.reason ?? "The download did not finish.");
    await reload();
  }, [adapter, reload]);

  useEffect(() => {
    if (!apiRef) return;
    apiRef.current = {
      installed(model) {
        return Boolean(snapshot?.families.some(family => family.variants.some(variant =>
          variant.model === model && variant.status === "installed")));
      },
      async ensureEngine() {
        const current = snapshot ?? await reload();
        if (!current || current.state === "not-installed") {
          const job = await adapter.install();
          if (job) await waitForJob(job);
          else await reload();
        } else if (current.state === "needs-update") {
          const job = await adapter.update();
          if (job) await waitForJob(job);
          else await reload();
        }
      },
      async download(variantId) {
        const job = await adapter.download(variantId);
        await waitForJob(job);
      },
      async load(variantId) {
        const options = recommendationRef.current ? loadOptionsFromRecommendation(recommendationRef.current) : undefined;
        await adapter.load(variantId, options);
        await reload();
        changed.current?.();
      },
    };
    return () => { if (apiRef) apiRef.current = null; };
  }, [apiRef, adapter, reload, snapshot, waitForJob]);

  const actions: EngineActions = {
    async download(variantId) { track(await adapter.download(variantId)); },
    async remove(variantId) { await adapter.remove(variantId); await reload(); onChanged?.(); },
    async pause(jobId) { track(await adapter.pause(jobId)); },
    async resume(jobId) { track(await adapter.resume(jobId)); },
    async load(variantId) {
      const options = recommendation ? loadOptionsFromRecommendation(recommendation) : undefined;
      await adapter.load(variantId, options);
      await reload();
      onChanged?.();
    },
    header: snapshot?.state === "not-installed" ? { label: "Install", async run() { track(await adapter.install()); await reload(); } }
      : snapshot?.state === "needs-update" ? { label: "Update", async run() { track(await adapter.update()); await reload(); } }
        : undefined,
  };
  return <EngineCard title="Hermes built-in" snapshot={snapshot} actions={actions} providerFallback="Hermes catalog"
    recommendation={recommendation}
    disabled={!client.online} note={error || (!snapshot && client.online ? "Reading Hermes’ local models…" : undefined)}
    noteTone={error ? "error" : undefined}>
    {children}
  </EngineCard>;
}

/**
 * Strata (github.com/Niko1221/Strata). On a supported PC Avatar installs it and
 * runs the catalog's builds. Elsewhere, and for its other models, the user runs
 * their own Strata: Avatar detects it and registers its served model, context
 * window and vision support with Hermes across all profiles.
 * Qwen4 35B-A3B on Strata v0.2.40+ is qualified for multi-profile concurrent
 * serving (256K context, 4+ slots, conversation KV reuse); other Strata models
 * remain experimental until individually qualified.
 */
function StrataCard({ client, hardware, managed, onManagedChanged, onChanged, recommendation }: {
  client: DeviceRuntimeClient;
  hardware?: LocalHardware;
  /** Strata as Avatar runs it; only on this computer. */
  managed?: ManagedStrataStatus;
  onManagedChanged(): Promise<void>;
  onChanged?(): void;
  /** Set when Strata is this computer's default engine. */
  recommendation?: LocalModelDefault;
}) {
  const [progress, setProgress] = useState("");
  const [status, setStatus] = useState<HermesStrataStatus>();
  const [error, setError] = useState("");
  const [endpointInput, setEndpointInput] = useState("");
  const [testNote, setTestNote] = useState("");
  const [testing, setTesting] = useState(false);

  const reload = useCallback(async (endpoint?: string) => {
    try {
      const result = await client.manageModels(endpoint
        ? { operation: "strata_status", endpoint }
        : { operation: "strata_status" });
      if (result.strata) {
        setStatus(result.strata);
        setError("");
        if (endpoint) onChanged?.();
      } else {
        setError(result.reason ?? "Strata could not be checked on this device.");
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [client, onChanged]);

  useEffect(() => {
    if (!client.online) return;
    void reload();
  }, [client.online, reload]);

  const runs = managed?.supported ? managed : undefined;
  const snapshot = useMemo(() => status || runs
    ? strataEngineSnapshot(status ?? { state: "not-installed" }, hardware, runs) : undefined, [status, hardware, runs]);
  async function after(operation: () => Promise<void>) {
    try { await operation(); } finally { setProgress(""); await onManagedChanged(); await reload(); onChanged?.(); }
  }
  const actions: EngineActions = runs ? {
    manages: variantId => strataBuild(variantId) !== undefined,
    download: variantId => after(() => setUpStrata(variantId, setProgress)),
    load: variantId => after(() => loadStrata(variantId)),
    remove: variantId => after(() => removeStrata(variantId)),
  } : {};

  async function testStrata() {
    if (!status?.model || testing) return;
    setTesting(true);
    setTestNote("");
    try {
      const res = await client.manageModels({ operation: "local_engine_test", engineId: "strata", model: status.model });
      if (res.status === "ok") {
        setTestNote(`Hermes check passed for ${status.model} (streaming + tool calling verified).`);
      } else {
        setTestNote(res.reason ?? "Hermes compatibility check failed.");
      }
    } catch (failure) {
      setTestNote(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setTesting(false);
    }
  }

  const runtimeDetails = [
    status?.contextTokens ? `${formatTokens(status.contextTokens)} context` : undefined,
    status?.parallel ? `${status.parallel} concurrent slot${status.parallel === 1 ? "" : "s"}` : undefined,
    status?.vision ? "vision" : undefined,
  ].filter(Boolean).join(" · ");

  const failure = error || (runs?.server.state !== "ready" ? runs?.error : undefined);
  const note = progress || failure || (!status ? (client.online ? "Looking for Strata…" : undefined)
    : status.state === "not-installed"
      ? runs
        ? "Avatar installs and runs Strata for you: download a model, or use Auto set up. It serves one model at a time, and Avatar llama.cpp stops while it runs."
        : "Install and run Strata yourself on this device. Avatar detects it on 127.0.0.1:8080 (or a custom port below) and registers it across all Hermes profiles."
      : status.reason ?? (status.qualified
        ? `Qualified for concurrent multi-profile Hermes serving${runtimeDetails ? ` (${runtimeDetails})` : ""}. Select its model under Strata in Model configs or Profiles.`
        : `Running${runtimeDetails ? ` (${runtimeDetails})` : ""}. Start Qwen4 35B-A3B in Strata for qualified multi-profile concurrency; other Strata models remain experimental.`));

  return <EngineCard title="Strata" snapshot={snapshot} endpoint={status?.endpoint} actions={actions} providerFallback="Strata"
    recommendation={recommendation} defaultEngine={recommendation !== undefined}
    availableLabel="Run in Strata" disabled={!client.online} note={note} noteTone={!progress && failure ? "error" : undefined}
    link={status?.state === "not-installed" && !runs ? { label: "Install Strata", href: status.installUrl } : undefined}>
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <Input className="w-60" placeholder="Custom Strata URL (e.g. http://127.0.0.1:8090)"
        aria-label="Custom Strata endpoint URL" value={endpointInput}
        onChange={event => setEndpointInput(event.target.value)} />
      <Button size="sm" variant="outline" disabled={!client.online}
        onClick={() => void reload(endpointInput.trim() || undefined)}>
        {endpointInput.trim() ? "Connect URL" : "Refresh"}
      </Button>
      {status?.state === "ready" && status.registered && status.model ? <Button size="sm" variant="outline"
        disabled={!client.online || testing} onClick={() => void testStrata()}>
        {testing ? "Testing…" : "Test with Hermes"}
      </Button> : null}
    </div>
    {testNote ? <StatusText role="status">{testNote}</StatusText> : null}
  </EngineCard>;
}

const PRESET_OPTIONS = LOCAL_ENGINE_PRESET_DEFAULTS.map(preset => ({
  id: preset.kind,
  label: preset.name,
  description: preset.description,
}));

/**
 * Plug-and-play BYOE (Bring Your Own Engine) section: lets users connect any
 * local or LAN OpenAI-compatible engine (qwengine, LM Studio, vLLM, SGLang,
 * external Ollama, custom llama.cpp, MLX-LM, custom Strata port, etc.) so
 * Hermes discovers its models, context window, and vision support cleanly.
 */
function CustomLocalEnginesSection({ client, onChanged }: {
  client: DeviceRuntimeClient;
  onChanged?(): void;
}) {
  const [engines, setEngines] = useState<HermesCustomLocalEngineStatus[]>([]);
  const [adding, setAdding] = useState(false);
  const [preset, setPreset] = useState<HermesCustomLocalEngineKind>("qwengine");
  const [name, setName] = useState("qwengine");
  const [baseUrl, setBaseUrl] = useState("http://127.0.0.1:8000/v1");
  const [apiKey, setApiKey] = useState("");
  const [defaultModel, setDefaultModel] = useState("");
  const [probe, setProbe] = useState<HermesCustomLocalEngineProbe>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [statusMessage, setStatusMessage] = useState("");

  const reload = useCallback(async () => {
    if (!client.online) return;
    try {
      const result = await client.manageModels({ operation: "local_engines_list" });
      if (result.status === "ok" && Array.isArray(result.engines)) {
        setEngines(result.engines);
      }
    } catch {
      // Older remote hosts may not support local_engines_list yet.
    }
  }, [client]);

  useEffect(() => { void reload(); }, [reload]);

  function selectPreset(nextKind: string) {
    const chosen = LOCAL_ENGINE_PRESET_DEFAULTS.find(item => item.kind === nextKind) ?? LOCAL_ENGINE_PRESET_DEFAULTS[0];
    setPreset(chosen.kind as HermesCustomLocalEngineKind);
    setName(chosen.name);
    setBaseUrl(chosen.defaultUrl);
    setProbe(undefined);
    setError("");
  }

  async function detect() {
    setBusy(true);
    setError("");
    setStatusMessage("");
    try {
      const result = await client.manageModels({
        operation: "local_engine_probe",
        baseUrl: baseUrl.trim(),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        preset,
      });
      if (result.status !== "ok" || !result.probe) {
        throw new Error(result.reason ?? "Could not reach that local engine.");
      }
      setProbe(result.probe);
      if (result.probe.models.length && !defaultModel) setDefaultModel(result.probe.models[0]!);
      setStatusMessage(result.probe.state === "ready"
        ? `Detected ${result.probe.models.length} model${result.probe.models.length === 1 ? "" : "s"}${result.probe.contextTokens ? ` · ${formatTokens(result.probe.contextTokens)} context` : ""}${result.probe.supportsVision ? " · vision" : ""}.`
        : "Endpoint did not answer yet. You can still save it and start the server later.");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  async function saveEngine() {
    setBusy(true);
    setError("");
    setStatusMessage("");
    try {
      const result = await client.manageModels({
        operation: "local_engine_register",
        name: name.trim(),
        kind: preset,
        baseUrl: baseUrl.trim(),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        ...(defaultModel.trim() ? { defaultModel: defaultModel.trim() } : {}),
      });
      if (result.status !== "ok") {
        throw new Error(result.reason ?? "Hermes could not register this local engine.");
      }
      if (Array.isArray(result.engines)) setEngines(result.engines);
      else await reload();
      setAdding(false);
      setApiKey("");
      setDefaultModel("");
      setProbe(undefined);
      setStatusMessage(`Connected ${name.trim()} to Hermes. Its models are now selectable in Model configs and Profiles.`);
      onChanged?.();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  async function removeEngine(engineId: string) {
    setError("");
    setStatusMessage("");
    const result = await client.manageModels({ operation: "local_engine_remove", engineId });
    if (result.status !== "ok") {
      throw new Error(result.reason ?? "Could not remove this local engine.");
    }
    if (Array.isArray(result.engines)) setEngines(result.engines);
    else await reload();
    onChanged?.();
  }

  async function testEngine(engineId: string, model: string) {
    setStatusMessage("");
    setError("");
    const result = await client.manageModels({ operation: "local_engine_test", engineId, model });
    if (result.status !== "ok") {
      throw new Error(result.reason ?? "Hermes compatibility check failed.");
    }
    setStatusMessage(`Hermes check passed for ${engineId} · ${model} (streaming + tool calling verified).`);
  }

  return <div className="grid min-w-0 gap-2.5" aria-label="Custom local engines">
    {engines.map(engine => {
      const snapshot = customLocalEngineSnapshot(engine);
      const firstModel = engine.models[0];
      const note = [
        `${engine.kind.toUpperCase()} · ${engine.baseUrl}`,
        engine.contextTokens ? `${formatTokens(engine.contextTokens)} context` : undefined,
        engine.supportsVision ? "vision" : undefined,
        engine.meetsHermes64k === false ? "Warning: context is below Hermes' 64K minimum" : undefined,
      ].filter(Boolean).join(" · ");
      return <EngineCard key={engine.id} title={engine.name} snapshot={snapshot} endpoint={engine.endpoint}
        providerFallback={engine.name} disabled={!client.online} note={note}
        actions={{
          header: { label: "Remove", run: () => removeEngine(engine.id) },
          ...(firstModel ? { load: (modelId) => testEngine(engine.id, modelId) } : {}),
        }}>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" disabled={!client.online} onClick={() => void reload()}>
            Refresh models
          </Button>
          {firstModel ? <Button size="sm" variant="outline" disabled={!client.online}
            onClick={() => void testEngine(engine.id, firstModel).catch(failure => setError(failure instanceof Error ? failure.message : String(failure)))}>
            Test with Hermes
          </Button> : null}
        </div>
      </EngineCard>;
    })}
    <SettingsGroup role="group" aria-label="Bring your own local engine">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="grid min-w-0 gap-0.5">
          <span className="text-sm font-medium text-foreground">Bring your own engine</span>
          <span className="text-xs text-muted-foreground">
            Connect any OpenAI-compatible local server (qwengine, LM Studio, vLLM, SGLang, external Ollama, custom llama.cpp, MLX-LM) directly to Hermes.
          </span>
        </div>
        <Button size="sm" variant="outline" disabled={!client.online} onClick={() => { setAdding(v => !v); setError(""); }}>
          {adding ? "Cancel" : "Add local engine"}
        </Button>
      </div>
      {adding ? <div className="mt-3 grid gap-2.5 rounded-md border border-border bg-muted/30 p-3">
        <div className="flex flex-wrap items-end gap-2">
          <SelectControl size="sm" className="w-52" label="Engine preset" value={preset} onChange={selectPreset} options={PRESET_OPTIONS} />
          <label className="grid gap-1 text-xs text-muted-foreground">
            Display name
            <Input className="w-44" aria-label="Local engine name" value={name} onChange={e => setName(e.target.value)} />
          </label>
          <label className="grid min-w-[16rem] flex-1 gap-1 text-xs text-muted-foreground">
            Endpoint URL
            <Input aria-label="Local engine URL" value={baseUrl} onChange={e => setBaseUrl(e.target.value)} placeholder="http://127.0.0.1:8000/v1" />
          </label>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid w-56 gap-1 text-xs text-muted-foreground">
            API key (optional, stored only in Hermes .env)
            <Input type="password" aria-label="Local engine API key" value={apiKey} onChange={e => setApiKey(e.target.value)} placeholder="Leave blank if none" />
          </label>
          <label className="grid w-56 gap-1 text-xs text-muted-foreground">
            Model ID (optional if auto-discovered)
            <Input aria-label="Local engine model ID" value={defaultModel} onChange={e => setDefaultModel(e.target.value)} placeholder="Auto-detected from /v1/models" />
          </label>
          <Button size="sm" variant="outline" disabled={!client.online || busy || !baseUrl.trim()} onClick={() => void detect()}>
            {busy ? "Checking…" : "Detect"}
          </Button>
          <Button size="sm" disabled={!client.online || busy || !name.trim() || !baseUrl.trim()} onClick={() => void saveEngine()}>
            Connect to Hermes
          </Button>
        </div>
        {probe?.meetsHermes64k === false ? <StatusText role="alert" tone="error">
          This server reported {formatTokens(probe.contextTokens ?? 0)} context, below Hermes’ 64K minimum. Increase its context window for reliable agent work.
        </StatusText> : null}
      </div> : null}
      {statusMessage ? <StatusText role="status">{statusMessage}</StatusText> : null}
      {error ? <StatusText role="alert" tone="error">{error}</StatusText> : null}
    </SettingsGroup>
  </div>;
}

/** Avatar's own llama.cpp on this computer, with launch settings per hardware tier. */
function AvatarLlamaCard({ client, onChanged, recommendation, defaultEngine, stockRecommendation, onDefaultsChanged }: {
  client: DeviceRuntimeClient;
  onChanged?(): void;
  recommendation?: LocalModelDefault;
  /** This computer's primary model runs here rather than on Strata. */
  defaultEngine?: boolean;
  stockRecommendation?: LocalModelDefault;
  onDefaultsChanged?(): void;
}) {
  const local = canRunAvatarLlama(client);
  const [status, setStatus] = useState<FastLlamaStatus>();
  const [progress, setProgress] = useState("");
  const reload = useCallback(async () => { setStatus(await avatarLlamaStatus()); }, []);
  useEffect(() => { if (local) void reload(); }, [local, reload]);
  const snapshot = useMemo(() => status ? avatarLlamaEngineSnapshot({
    installed: status.installed, build: status.build, models: status.models,
    server: { state: status.server.state, model: status.server.model, contextTokens: status.server.contextTokens },
  }) : undefined, [status]);
  if (!local) return null;
  async function after(operation: () => Promise<void>) {
    try { await operation(); } finally { setProgress(""); await reload(); onChanged?.(); }
  }
  const actions: EngineActions = {
    download: variantId => after(() => setUpAvatarLlama(variantId, setProgress, recommendation)),
    load: variantId => after(() => loadAvatarLlama(variantId, recommendation)),
    remove: variantId => after(() => removeAvatarLlama(variantId)),
    header: status && !status.installed
      ? { label: "Install", run: () => after(async () => { await fastLlama({ operation: "install" }); }) } : undefined,
  };
  const note = progress || status?.error
    || (!status ? "Reading Avatar llama.cpp…"
      : `${defaultEngine ? "Default local engine on this computer" : "Runs the smaller backups and models you tune yourself; Strata stops while it runs"}. It serves one model at a time; loading another replaces it, and profiles on Avatar llama.cpp use the loaded one.`);
  return <EngineCard title="Avatar llama.cpp" snapshot={snapshot} endpoint={status?.server.endpoint} actions={actions}
    providerFallback="Avatar" recommendation={recommendation} recommendSettings defaultEngine={defaultEngine}
    disabled={!client.online} note={note} noteTone={!progress && status?.error ? "error" : undefined}>
    {recommendation && stockRecommendation ? <AvatarLlamaSettings
      recommendation={recommendation} stock={stockRecommendation} onChanged={onDefaultsChanged} /> : null}
  </EngineCard>;
}

/** Editable launch settings for the current hardware tier; saved overrides survive Auto set up. */
function AvatarLlamaSettings({ recommendation, stock, onChanged }: {
  recommendation: LocalModelDefault;
  stock: LocalModelDefault;
  onChanged?(): void;
}) {
  const explicit = Boolean(readAvatarLlamaDefault(stock.tier));
  const [contextTokens, setContextTokens] = useState(String(recommendation.contextTokens));
  const [kvCacheType, setKvCacheType] = useState(recommendation.kvCacheType);
  const [draft, setDraft] = useState(recommendation.draft ? String(recommendation.draft.tokens) : "off");
  useEffect(() => {
    setContextTokens(String(recommendation.contextTokens));
    setKvCacheType(recommendation.kvCacheType);
    setDraft(recommendation.draft ? String(recommendation.draft.tokens) : "off");
  }, [recommendation]);
  function save() {
    const override: LocalModelDefaultOverride = {
      contextTokens: Number(contextTokens),
      kvCacheType: kvCacheType === "q4_0" ? "q4_0" : "q8_0",
      ...(draft === "off" ? { draftMode: "off" as const } : { draftMode: "auto" as const, draftTokens: Number(draft) }),
    };
    writeAvatarLlamaDefault(stock.tier, override);
    onChanged?.();
  }
  function reset() {
    writeAvatarLlamaDefault(stock.tier, null);
    onChanged?.();
  }
  return <div className="grid gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-2" role="group" aria-label="Avatar llama.cpp launch settings">
    <p className="text-xs text-muted-foreground">
      Launch settings for this {stock.tierLabel}
      {explicit ? " (your saved choice)" : " (recommended default)"}. Load and Auto set up use these for Avatar llama.cpp.
    </p>
    <div className="flex min-w-0 flex-wrap items-end gap-2">
      <SelectControl size="sm" className="w-28" label="Context window" value={contextTokens} onChange={setContextTokens} options={CONTEXT_OPTIONS} />
      <SelectControl size="sm" className="w-28" label="KV cache" value={kvCacheType} onChange={value => setKvCacheType(value as "q8_0" | "q4_0")} options={KV_OPTIONS} />
      <SelectControl size="sm" className="w-44" label="Draft" value={draft} onChange={setDraft} options={DRAFT_OPTIONS} />
      <Button size="sm" variant="outline" onClick={save}>Save for this hardware</Button>
      {explicit ? <Button size="sm" variant="ghost" onClick={reset}>Reset to recommended</Button> : null}
    </div>
  </div>;
}

function mergeJobs(current: readonly EngineJob[] = [], updates: readonly EngineJob[]): EngineJob[] {
  const byId = new Map(current.map(job => [job.jobId, job]));
  for (const job of updates) byId.set(job.jobId, { ...byId.get(job.jobId), ...job });
  return [...byId.values()].slice(-32);
}

const STATE_BADGES: Record<string, { label: string; variant: "success" | "info" | "secondary" | "warning" | "error" }> = {
  ready: { label: "Running", variant: "success" },
  starting: { label: "Starting", variant: "info" },
  stopped: { label: "Stopped", variant: "secondary" },
  "not-installed": { label: "Not installed", variant: "secondary" },
  "needs-update": { label: "Update available", variant: "warning" },
  unsupported: { label: "Unsupported", variant: "secondary" },
};

function EngineCard({ title, snapshot, endpoint, actions, providerFallback, recommendation, recommendSettings, defaultEngine, disabled, note, noteTone, availableLabel, link, children }: {
  title: string;
  /** The device tier's default; marked on its family row and summarised above the models. */
  recommendation?: LocalModelDefault;
  /** Show the build and launch settings (Avatar llama.cpp); Hermes built-in keeps its own presets. */
  recommendSettings?: boolean;
  /** Mark this card as the default local engine on this computer. */
  defaultEngine?: boolean;
  snapshot?: EngineSnapshot;
  endpoint?: string;
  actions: EngineActions;
  providerFallback: string;
  disabled: boolean;
  note?: string;
  noteTone?: "error";
  /** Pill for a model the engine can run but Avatar cannot fetch (Strata). */
  availableLabel?: string;
  /** An external page in the header, e.g. an engine's own install instructions. */
  link?: { label: string; href: string };
  children?: ReactNode;
}) {
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState("");
  async function run(key: string, operation: () => Promise<void>) {
    setBusy(key);
    setError("");
    try { await operation(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(undefined); }
  }
  const state = snapshot ? STATE_BADGES[snapshot.state] ?? { label: "Unavailable", variant: "error" as const } : undefined;
  const health = !snapshot ? undefined
    : snapshot.state === "ready" ? `${endpoint ? `${endpoint} · ` : ""}Endpoint responding`
      : snapshot.state === "stopped" ? `${endpoint ? `${endpoint} · ` : ""}Endpoint not responding` : undefined;
  const groups = snapshot ? familiesByProvider(snapshot, providerFallback) : [];
  const recommendedFamily = recommendation && snapshot?.families.some(family => family.familyId === recommendation.familyId)
    ? CURATED_MODEL_FAMILIES.find(family => family.familyId === recommendation.familyId) : undefined;
  const installing = (snapshot?.jobs ?? []).find(job => (job.kind === "install" || job.kind === "update") && job.state === "running");
  return <Collapsible.Root className="min-w-0">
    <SettingsGroup role="group" aria-label={`${title} engine`}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <Collapsible.Trigger className="group flex min-w-0 flex-[1_1_14rem] cursor-pointer items-center gap-2 rounded-md text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-data-[panel-open]:rotate-90 motion-reduce:transition-none" />
          <span className="grid min-w-0 gap-0.5">
            <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium leading-5 text-foreground">
              <span>{title}{snapshot?.engineVersion ? <span className="ms-1.5 font-normal text-muted-foreground">{snapshot.engineVersion}</span> : null}</span>
              {defaultEngine ? <Badge variant="info">Default</Badge> : null}
            </span>
            {health ? <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{health}</span> : null}
          </span>
        </Collapsible.Trigger>
        <div className="ms-auto flex shrink-0 items-center gap-2">
          {state ? <Badge variant={state.variant}>{state.label}</Badge> : null}
          {link ? <a className="text-sm font-medium text-foreground underline underline-offset-2" href={link.href} target="_blank" rel="noreferrer">{link.label}</a> : null}
          {actions.header ? <Button size="sm" variant="outline" disabled={disabled || Boolean(busy) || Boolean(installing)}
            onClick={() => void run("header", actions.header!.run)}>
            {busy === "header" || installing ? `${actions.header.label === "Install" ? "Installing" : "Updating"}…` : actions.header.label}
          </Button> : null}
        </div>
      </div>
      <Collapsible.Panel className="grid min-w-0 gap-3">
        {note ? <StatusText role={noteTone === "error" ? "alert" : "status"} tone={noteTone}>{note}</StatusText> : null}
        {snapshot?.reason ? <StatusText>{snapshot.reason}</StatusText> : null}
        {recommendation && recommendedFamily ? <p role="note" aria-label="Recommended default"
          className="rounded-md border border-border bg-muted/50 px-2.5 py-1.5 text-xs text-foreground [overflow-wrap:anywhere]">
          <span className="font-medium">Recommended for this {recommendation.tierLabel}:</span> {recommendedFamily.label}
          {recommendSettings ? ` · ${describeLocalModelDefault(recommendation)}` : ""}
        </p> : null}
        {children}
        {groups.map(group => <div key={group.provider} className="grid gap-1">
          <h4 className="text-xs font-medium text-muted-foreground">{group.provider}</h4>
          <ul className="divide-y divide-border" aria-label={`${title} models from ${group.provider}`}>
            {group.families.map(family => <FamilyRow key={family.familyId} family={family} jobs={snapshot?.jobs ?? []}
              recommended={family.familyId === recommendation?.familyId ? recommendation : undefined}
              availableLabel={availableLabel} actions={actions} disabled={disabled || Boolean(busy)} busy={busy} run={run} />)}
          </ul>
        </div>)}
        {snapshot && !snapshot.families.length ? <StatusText>No models to show.</StatusText> : null}
        {error ? <StatusText role="alert" tone="error">{error}</StatusText> : null}
      </Collapsible.Panel>
    </SettingsGroup>
  </Collapsible.Root>;
}

/** The tag after `:` (Ollama sizes such as `4b`), else the quantization. */
function variantName(variant: ModelVariant): string {
  const colon = variant.variantId.lastIndexOf(":");
  const tag = colon > 0 ? variant.variantId.slice(colon + 1) : undefined;
  if (tag && variant.quantization && variant.quantization.toLowerCase() !== tag.toLowerCase()) return `${tag} · ${variant.quantization}`;
  return tag ?? variant.quantization ?? variant.label ?? variant.variantId;
}

function variantFacts(variant: ModelVariant): string {
  const size = variant.installedBytes ?? variant.downloadBytes;
  return [
    size ? formatSize(size) : undefined,
    variant.requiredMemoryBytes ? `needs ${formatSize(variant.requiredMemoryBytes)} memory` : undefined,
    variant.placement?.grantedContextTokens ? `loaded at ${formatTokens(variant.placement.grantedContextTokens)} context` : undefined,
    variant.placement?.spilled ? "some weights in system RAM" : undefined,
  ].filter(Boolean).join(" · ");
}

function formatTokens(tokens: number): string {
  return tokens >= 1024 ? `${Math.round(tokens / 1024)}K` : String(tokens);
}

const PILLS: Record<VariantView["kind"], "success" | "info" | "warning" | "secondary" | "error"> = {
  installed: "success", downloading: "info", paused: "warning", available: "secondary", failed: "error", blocked: "warning",
};

function pillText(view: VariantView, availableLabel = "Available"): string {
  switch (view.kind) {
    case "installed": return "Installed";
    case "downloading": return view.percent != null ? `Downloading ${view.percent}%` : "Downloading…";
    case "paused": return view.percent != null ? `Paused ${view.percent}%` : "Paused";
    case "available": return availableLabel;
    case "failed": return "Failed";
    case "blocked": return view.label;
  }
}

function FamilyRow({ family, jobs, recommended, availableLabel, actions, disabled, busy, run }: {
  family: ModelFamily;
  availableLabel?: string;
  recommended?: LocalModelDefault;
  jobs: readonly EngineJob[];
  actions: EngineActions;
  disabled: boolean;
  busy?: string;
  run(key: string, operation: () => Promise<void>): Promise<void>;
}) {
  const [chosen, setChosen] = useState<string>();
  const variant = family.variants.find(item => item.variantId === chosen) ?? defaultVariant(family, jobs, recommended?.quantization);
  const view = variantView(variant, jobs);
  const name = family.label;
  const context = contextRange(variant);
  const key = (verb: string) => `${verb}:${variant.variantId}`;
  const button = (verb: string, label: string, operation: () => Promise<void>) => <Button size="sm" variant="outline"
    aria-label={`${label} ${name}`} disabled={disabled} onClick={() => void run(key(verb), operation)}>
    {busy === key(verb) ? `${label}…` : label}
  </Button>;
  const managed = actions.manages?.(variant.variantId) ?? true;
  const { download, remove, load } = managed ? actions : {} as EngineActions;
  const action = view.kind === "available" && download ? button("download", "Download", () => download(variant.variantId))
    : view.kind === "failed" && download ? button("download", "Retry", () => download(variant.variantId))
      : view.kind === "installed" && (load || remove) ? <>
        {load ? button("load", recommended ? "Load recommended" : "Load", () => load(variant.variantId)) : null}
        {remove ? button("remove", "Remove", () => remove(variant.variantId)) : null}
      </>
        : view.kind === "downloading" && view.jobId && actions.pause ? button("pause", "Pause", () => actions.pause!(view.jobId!))
          : view.kind === "paused" && view.jobId && actions.resume ? button("resume", "Resume", () => actions.resume!(view.jobId!))
            : view.kind === "paused" && download ? button("download", "Resume", () => download(variant.variantId))
              : null;
  const detail = view.kind === "failed" ? view.reason : view.kind === "blocked" && view.reason ? view.reason : variantFacts(variant);
  const progress = view.kind === "downloading" || view.kind === "paused" ? view.percent : undefined;
  return <li className="grid gap-1.5 py-2" aria-label={name}>
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
      <div className="grid min-w-0 flex-[1_1_12rem] gap-0.5">
        <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium [overflow-wrap:anywhere]" title={variant.model}>
          {name}{recommended ? <Badge variant="info">Recommended</Badge> : null}
        </p>
        {detail ? <p className={cn("text-xs [overflow-wrap:anywhere]", view.kind === "failed" ? "text-destructive-foreground" : "text-muted-foreground")}>{detail}</p> : null}
      </div>
      <div className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
        {context ? <Badge variant="outline" title="Context window">{context}</Badge> : null}
        {family.variants.length > 1
          ? <SelectControl size="sm" className="w-44" label={`${name} variant`} value={variant.variantId} onChange={setChosen}
            options={family.variants.map(item => ({ id: item.variantId, label: variantName(item), description: variantFacts(item) || undefined }))} />
          : <span className="text-xs text-muted-foreground">{variantName(variant)}</span>}
        <Badge variant={PILLS[view.kind]}>{pillText(view, actions.manages && managed ? undefined : availableLabel)}</Badge>
        {action}
      </div>
    </div>
    {view.kind === "downloading" || view.kind === "paused"
      ? <progress className="h-1.5 w-full" aria-label={`${name} download`} max={100} value={progress} /> : null}
  </li>;
}
