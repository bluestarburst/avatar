import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  HarnessAdapter,
  HermesLocalAutoCandidate,
  HermesLocalBindingSummary,
  HermesLocalHostSummary,
  HermesLocalRuntimeAutoApplyResult,
  HermesLocalRuntimeAutoPlanResult,
  HermesLocalRuntimeAutoRecheckResult,
  HermesLocalRuntimeBackend,
  HermesLocalRuntimeJob,
  HermesLocalRuntimeStatusResult,
  HermesModelsCommand,
  HermesModelsResult,
} from "@assistant/adapters/browser";
import type { DeviceLocalRuntimeProjection, DeviceModelCatalog } from "@assistant/core/harness-fleet";
import {
  AlertDialog,
  AlertDialogPopup,
  Badge,
  Button,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Notice,
  SelectControl,
  SettingsFooter,
  SettingsRow,
  SettingsSection,
  Spinner,
} from "../design/index.js";

export interface PairedHostLocalInferenceSource {
  hostDeviceId?: string;
  hostDisplayName?: string;
  online: boolean;
  loadCatalog?: () => Promise<DeviceModelCatalog>;
}

export interface LocalInferenceSettingsProps {
  mode?: "host" | "client";
  harness?: Pick<HarnessAdapter, "manageModels">;
  pairedHost?: PairedHostLocalInferenceSource;
  onApplied?: () => void;
  embedded?: boolean;
}

const JOB_POLL_INTERVAL_MS = 1_500;

const BLOCKER_LABELS: Record<string, string> = {
  insufficient_ram: "Not enough free system RAM after reserving OS headroom",
  insufficient_vram: "Not enough free GPU VRAM",
  insufficient_disk: "Not enough free disk space for weights",
  runtime_not_installed: "Required pinned engine is not installed yet",
  runtime_revision_mismatch: "Installed engine revision does not match the qualified preset",
  weights_not_staged: "Model weights are not downloaded yet",
  no_qualified_receipt: "No verified hardware qualification receipt for this host",
  exceeds_auto_resource_envelope: "Measured peak memory exceeds this host's Auto capacity after the RAM reserve and GPU margin",
  unmeasured_resource_envelope: "Qualification receipt lacks a complete measured memory envelope",
  unmapped_managed_artifact: "The pinned Hermes managed catalog has no artifact matching the qualified preset",
  // Reported by hosts running an Assistant release before the receipt-envelope policy.
  exceeds_auto_parameter_cap: "Exceeds the ~8B parameter limit on this host's older Avatar release",
  policy_not_auto: "Offered by explicit selection only",
  launch_plan_refused: "Does not fit the required 64K context window in memory",
  unsupported_backend: "Backend is unavailable on this host",
  driver_too_old: "GPU driver version is below the qualified minimum",
};


function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "Unknown";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.trunc(bytes)} B`;
}

function formatLatency(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "N/A";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${Math.round(ms)} ms`;
}

function formatParams(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "Unknown";
  if (count >= 1_000_000_000) return `${(count / 1_000_000_000).toFixed(1).replace(/\.0$/u, "")}B`;
  if (count >= 1_000_000) return `${Math.round(count / 1_000_000)}M`;
  return String(Math.round(count));
}

function formatBlocker(code: string): string {
  return BLOCKER_LABELS[code] ?? code.replace(/_/gu, " ");
}

function memoryKindLabel(kind: "host" | "dedicated" | "unified" | undefined): string {
  if (kind === "dedicated") return "Dedicated GPU VRAM";
  if (kind === "unified") return "Unified memory";
  return "Host RAM";
}

function backendLabel(backend: HermesLocalRuntimeBackend | null | undefined): string {
  if (!backend) return "None";
  switch (backend) {
    case "cuda":
      return "CUDA";
    case "metal":
      return "Metal";
    case "vulkan":
      return "Vulkan";
    case "hip":
      return "HIP / ROCm";
    case "cpu":
      return "CPU";
  }
}

function autoStatusLabel(status: DeviceLocalRuntimeProjection["autoStatus"]): string {
  switch (status) {
    case "ready":
      return "Ready";
    case "eligible":
      return "Eligible";
    case "installing":
      return "Installing";
    case "no_candidate":
      return "No Auto fit";
    case "stale":
      return "Recheck recommended";
    case "unsupported":
      return "Unsupported";
  }
}

function autoStatusVariant(
  status: DeviceLocalRuntimeProjection["autoStatus"],
): "success" | "info" | "warning" | "secondary" {
  switch (status) {
    case "ready":
      return "success";
    case "eligible":
    case "installing":
      return "info";
    case "stale":
    case "no_candidate":
      return "warning";
    case "unsupported":
      return "secondary";
  }
}

function formatHostHardwareSummary(host: HermesLocalHostSummary | undefined): string {
  if (!host) return "Host hardware telemetry unavailable.";
  const parts = [
    `${host.os}/${host.arch}`,
    host.accelerator ? `${host.accelerator}${host.driver ? ` (driver ${host.driver})` : ""}` : "CPU only",
    memoryKindLabel(host.memoryKind),
    `RAM ${formatBytes(host.availableRamBytes)} free / ${formatBytes(host.totalRamBytes)} total (${formatBytes(host.reservedRamBytes)} OS reserve)`,
  ];
  if (host.totalVramBytes !== null) {
    parts.push(`VRAM ${formatBytes(host.availableVramBytes)} free / ${formatBytes(host.totalVramBytes)} total`);
  }
  if (typeof host.freeDiskBytes === "number") {
    parts.push(`Disk ${formatBytes(host.freeDiskBytes)} free`);
  }
  return parts.join(" · ");
}

function formatEngineStatusSummary(status: HermesLocalRuntimeStatusResult | undefined): string {
  const modeText = status?.auto?.mode === "auto" ? "Auto mode" : "Manual mode";
  const backendText = status?.backend
    ? `${backendLabel(status.backend)}${status.engineTag ? ` (${status.engineTag})` : ""}`
    : "No engine configured";
  return `${modeText} · ${backendText}`;
}

function formatCandidateMetrics(candidate: HermesLocalAutoCandidate): string {
  const parts: string[] = [
    `${formatParams(candidate.parameterCount)}`,
    `${candidate.servedContextTokens ? `${Math.round(candidate.servedContextTokens / 1024)}K context` : "64K context"}`,
  ];
  if (candidate.backend) parts.push(backendLabel(candidate.backend));
  if (candidate.metrics) {
    if (candidate.metrics.warmDecodeTokPerSec !== null) {
      parts.push(`${candidate.metrics.warmDecodeTokPerSec.toFixed(1)} tok/s`);
    }
    if (candidate.metrics.warmVisibleMs !== null) {
      parts.push(`warm ${formatLatency(candidate.metrics.warmVisibleMs)}`);
    }
    if (candidate.metrics.coldVisibleMs !== null) {
      parts.push(`cold ${formatLatency(candidate.metrics.coldVisibleMs)}`);
    }
    if (candidate.metrics.toolWallMs !== null) {
      parts.push(`tool ${formatLatency(candidate.metrics.toolWallMs)}`);
    }
    parts.push(`peak ${formatBytes(candidate.metrics.peakMemoryBytes)}`);
  }
  if (typeof candidate.memoryHeadroomBytes === "number") {
    parts.push(`${formatBytes(candidate.memoryHeadroomBytes)} headroom`);
  }
  if (candidate.staged === false && typeof candidate.requiredDownloadBytes === "number" && candidate.requiredDownloadBytes > 0) {
    parts.push(`download ${formatBytes(candidate.requiredDownloadBytes)}`);
  }
  return parts.join(" · ");
}

function hasLocalRuntimePayload(result: HermesModelsResult): boolean {
  return Boolean(
    result.host
      || result.auto
      || result.availableBackends !== undefined
      || result.models !== undefined
      || result.running !== undefined
      || result.backend !== undefined
      || result.activeModelId !== undefined
      || result.jobs !== undefined,
  );
}

function asStatusResult(result: HermesModelsResult): HermesLocalRuntimeStatusResult {
  if (result.status === "ok" && !hasLocalRuntimePayload(result)) {
    return { status: "unsupported", reason: "Hermes-managed local inference is unsupported on this host." };
  }
  return {
    status: result.status === "conflict" ? "unavailable" : result.status,
    version: result.version,
    enabled: result.enabled,
    backend: result.backend,
    engineTag: result.engineTag,
    running: result.running,
    activeModelId: result.activeModelId,
    models: result.models,
    availableBackends: result.availableBackends,
    installedBackends: result.installedBackends,
    catalogModels: result.catalogModels,
    jobs: result.jobs,
    host: result.host,
    auto: result.auto,
    reason: result.reason,
  };
}

function asPlanResult(result: HermesModelsResult): HermesLocalRuntimeAutoPlanResult {
  return {
    status: result.status === "conflict" ? "unavailable" : result.status,
    version: result.version,
    workload: result.workload,
    host: result.host,
    currentBinding: result.currentBinding,
    recommended: result.recommended,
    rankedCandidates: result.rankedCandidates,
    disqualifiedCandidates: result.disqualifiedCandidates,
    manualOptions: result.manualOptions,
    cacheValid: result.cacheValid,
    reason: result.reason,
  };
}

function asApplyResult(result: HermesModelsResult): HermesLocalRuntimeAutoApplyResult {
  return {
    status: result.status === "conflict" ? "unavailable" : result.status,
    state: result.state === "installing" || result.state === "downloading" || result.state === "applied"
      ? result.state
      : undefined,
    code: result.code,
    jobId: result.jobId,
    backend: result.backend ?? undefined,
    engineTag: result.engineTag,
    modelId: result.modelId,
    candidateId: result.candidateId,
    variantId: result.variantId,
    presetSha256: result.presetSha256,
    toolCalling: result.toolCalling,
    streaming: result.streaming,
    effectiveContext: result.effectiveContext,
    cacheValid: result.cacheValid,
    currentBinding: result.currentBinding,
    recommended: result.recommended ?? undefined,
    host: result.host,
    disqualifiedCandidates: result.disqualifiedCandidates,
    reason: result.reason,
  };
}

function asRecheckResult(result: HermesModelsResult): HermesLocalRuntimeAutoRecheckResult {
  return {
    status: result.status === "conflict" ? "unavailable" : result.status,
    version: result.version,
    fitOk: result.fitOk,
    currentSelection: result.currentSelection,
    recommendedDowngrade: result.recommendedDowngrade,
    memoryHeadroomBytes: result.memoryHeadroomBytes,
    cacheValid: result.cacheValid,
    reason: result.reason,
  };
}

function mergeJobs(existing: HermesLocalRuntimeJob[], next: HermesLocalRuntimeJob): HermesLocalRuntimeJob[] {
  const index = existing.findIndex((item) => item.jobId === next.jobId);
  if (index === -1) return [next, ...existing];
  return existing.map((item, idx) => (idx === index ? next : item));
}

function ClientLocalInferenceView({ pairedHost }: { pairedHost?: PairedHostLocalInferenceSource }) {
  const [catalog, setCatalog] = useState<DeviceModelCatalog>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const hostId = pairedHost?.hostDeviceId;
  const hostOnline = Boolean(pairedHost?.online);
  const hostName = pairedHost?.hostDisplayName ?? hostId ?? "paired host";

  const refresh = useCallback(async (signal?: { cancelled: boolean }) => {
    if (!hostId || !hostOnline || !pairedHost?.loadCatalog) return;
    setLoading(true);
    setError("");
    try {
      const next = await pairedHost.loadCatalog();
      if (!signal?.cancelled && next.deviceId === hostId) setCatalog(next);
    } catch (err) {
      if (!signal?.cancelled) setError(err instanceof Error ? err.message : "Could not read paired host local inference status.");
    } finally {
      if (!signal?.cancelled) setLoading(false);
    }
  }, [hostId, hostOnline, pairedHost]);

  useEffect(() => {
    const signal = { cancelled: false };
    setCatalog(undefined);
    setError("");
    if (!hostId || !hostOnline || !pairedHost?.loadCatalog) {
      setLoading(false);
      return () => { signal.cancelled = true; };
    }
    void refresh(signal);
    return () => { signal.cancelled = true; };
  }, [hostId, hostOnline, pairedHost?.loadCatalog, refresh]);

  const localRuntime = catalog?.localRuntime;
  return (
    <SettingsSection
      title="Remote inference"
      aria-label="Remote inference status"
      description="Model runtime status reported by the computer selected for chats."
    >
      {!hostId ? (
        <SettingsRow
          title="Paired host"
          description="Select a computer in Devices to see its model runtime status."
          control={<Badge variant="secondary">Not paired</Badge>}
        />
      ) : !hostOnline ? (
        <SettingsRow
          title={hostName}
          description={`${hostName} is offline. Its model runtime status will be available when it reconnects.`}
          control={<Badge variant="secondary">Offline</Badge>}
        />
      ) : loading && !catalog ? (
        <SettingsRow
          title={hostName}
          description="Reading local inference readiness from your paired host…"
          control={<Spinner />}
        />
      ) : error ? (
        <Notice variant="error" title="Could not read paired host local inference">{error}</Notice>
      ) : !localRuntime ? (
        <SettingsRow
          title={hostName}
          description="This paired host does not report Hermes-managed local inference status yet. Update Avatar on that host to view local runtime readiness."
          control={<Badge variant="secondary">Unsupported</Badge>}
        />
      ) : !localRuntime.supported || localRuntime.autoStatus === "unsupported" ? (
        <SettingsRow
          title={hostName}
          description={localRuntime.reason ?? "This paired host does not support Hermes-managed local inference."}
          control={<Badge variant="secondary">Unsupported</Badge>}
        />
      ) : (
        <>
          <SettingsRow
            title={hostName}
            description={localRuntime.reason ?? "Runs on the selected computer."}
            status={[
              `Mode: ${localRuntime.mode === "auto" ? "Auto" : "Manual"}`,
              localRuntime.activeModelId ? `Model: ${localRuntime.activeModelId}` : "No active model",
              localRuntime.backend ? `Backend: ${backendLabel(localRuntime.backend)}${localRuntime.engineTag ? ` (${localRuntime.engineTag})` : ""}` : undefined,
            ].filter(Boolean).join(" · ")}
            control={
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant={localRuntime.running ? "success" : "secondary"}>
                  {localRuntime.running ? "Running" : "Stopped"}
                </Badge>
                <Badge variant={autoStatusVariant(localRuntime.autoStatus)}>
                  {autoStatusLabel(localRuntime.autoStatus)}
                </Badge>
              </div>
            }
          />
          {localRuntime.accelerator || localRuntime.totalRamBytes !== undefined ? (
            <SettingsRow
              title="Host capacity"
              description={[
                localRuntime.accelerator ?? "CPU",
                memoryKindLabel(localRuntime.memoryKind),
                localRuntime.totalRamBytes !== undefined
                  ? `RAM ${formatBytes(localRuntime.availableRamBytes)} free / ${formatBytes(localRuntime.totalRamBytes)}`
                  : undefined,
                localRuntime.totalVramBytes !== undefined ? `VRAM ${formatBytes(localRuntime.totalVramBytes)}` : undefined,
              ].filter(Boolean).join(" · ")}
            />
          ) : null}
        </>
      )}
      {hostId && hostOnline && pairedHost?.loadCatalog ? (
        <SettingsFooter>
          <Button variant="outline" size="sm" disabled={loading} onClick={() => void refresh()}>
            Refresh
          </Button>
        </SettingsFooter>
      ) : null}
    </SettingsSection>
  );
}

/** Local inference setup, Auto fit explanation, manual choices, and job progress for eligible desktop hosts. */
export function LocalInferenceSettings({
  mode = "host",
  harness,
  pairedHost,
  onApplied,
  embedded,
}: LocalInferenceSettingsProps) {
  if (mode === "client") {
    return <ClientLocalInferenceView pairedHost={pairedHost} />;
  }
  return <HostLocalInferenceView harness={harness} onApplied={onApplied} embedded={embedded} />;
}

function HostLocalInferenceView({
  harness,
  onApplied,
  embedded,
}: Pick<LocalInferenceSettingsProps, "harness" | "onApplied" | "embedded">) {

  const [statusResult, setStatusResult] = useState<HermesLocalRuntimeStatusResult>();
  const [planResult, setPlanResult] = useState<HermesLocalRuntimeAutoPlanResult>();
  const [recheckResult, setRecheckResult] = useState<HermesLocalRuntimeAutoRecheckResult>();
  const [jobs, setJobs] = useState<HermesLocalRuntimeJob[]>([]);
  const [selectedBackend, setSelectedBackend] = useState<HermesLocalRuntimeBackend | "">("");
  const [manualModelId, setManualModelId] = useState("");
  const [runtimeModelId, setRuntimeModelId] = useState("");
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string>();
  const [statusMessage, setStatusMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [confirmReplaceOpen, setConfirmReplaceOpen] = useState(false);
  const [preservedBinding, setPreservedBinding] = useState<HermesLocalBindingSummary>();

  const mountedRef = useRef(true);
  const pollingRef = useRef(false);

  const runCommand = useCallback(async (command: HermesModelsCommand): Promise<HermesModelsResult> => {
    if (!harness?.manageModels) {
      throw new Error("Local inference management is unavailable on this host.");
    }
    return harness.manageModels(command);
  }, [harness]);

  const loadHostState = useCallback(async (clearBanner = false) => {
    if (!harness?.manageModels) {
      setStatusResult({ status: "unsupported", reason: "Local inference management is unavailable on this host." });
      setPlanResult(undefined);
      setLoading(false);
      return;
    }
    if (clearBanner) {
      setErrorMessage("");
      setStatusMessage("");
    }
    setLoading(true);
    try {
      const rawStatus = await runCommand({ operation: "local_runtime_status", includeCatalog: true });
      if (!mountedRef.current) return;
      const nextStatus = asStatusResult(rawStatus);
      setStatusResult(nextStatus);
      if (nextStatus.status !== "ok") {
        setPlanResult(undefined);
        if (nextStatus.status === "unavailable" || nextStatus.status === "busy") {
          setErrorMessage(nextStatus.reason ?? "Local inference status is unavailable.");
        }
        return;
      }
      if (nextStatus.jobs?.length) {
        setJobs((current) => {
          let merged = current;
          for (const item of nextStatus.jobs ?? []) merged = mergeJobs(merged, item);
          return merged;
        });
      }
      const rawPlan = await runCommand({ operation: "local_runtime_auto_plan", workload: "both", includeManual: false });
      if (!mountedRef.current) return;
      const nextPlan = asPlanResult(rawPlan);
      if (nextPlan.status === "ok") {
        setPlanResult(nextPlan);
        setSelectedBackend((current) => {
          const backends = nextStatus.availableBackends ?? [];
          if (current && backends.includes(current)) return current;
          return nextStatus.backend ?? nextPlan.recommended?.backend ?? nextStatus.installedBackends?.[0]
            ?? backends.find(backend => backend !== "cpu") ?? backends[0] ?? "";
        });
      } else {
        setPlanResult(undefined);
        if (nextPlan.reason) setErrorMessage(nextPlan.reason);
      }
    } catch (err) {
      if (mountedRef.current) {
        setErrorMessage(err instanceof Error ? err.message : "Could not load local inference status.");
      }
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [harness, runCommand]);

  useEffect(() => {
    mountedRef.current = true;
    setStatusResult(undefined);
    setPlanResult(undefined);
    setRecheckResult(undefined);
    setJobs([]);
    setStatusMessage("");
    setErrorMessage("");
    void loadHostState();
    return () => {
      mountedRef.current = false;
    };
  }, [loadHostState]);

  const runningJobIds = useMemo(
    () => jobs.filter((job) => job.state === "running").map((job) => job.jobId),
    [jobs],
  );

  useEffect(() => {
    if (runningJobIds.length === 0 || !harness?.manageModels) return;
    const poll = async () => {
      if (pollingRef.current || !mountedRef.current) return;
      pollingRef.current = true;
      let anyDone = false;
      let anyAutoApplied = false;
      try {
        for (const jobId of runningJobIds) {
          const res = await runCommand({ operation: "local_runtime_job", jobId });
          if (!mountedRef.current) return;
          if (res.status !== "ok") {
            const failReason = res.reason ?? "Local inference job could not be polled.";
            setJobs((current) => current.map((item) => (
              item.jobId === jobId ? { ...item, state: "error", canPause: false, canResume: false, reason: failReason } : item
            )));
            setErrorMessage(failReason);
            continue;
          }
          const updated: HermesLocalRuntimeJob = {
            status: "ok",
            jobId,
            ...(res.kind ? { kind: res.kind } : {}),
            state: res.state === "paused" || res.state === "done" || res.state === "error" ? res.state : "running",
            phase: res.phase ?? "working",
            doneBytes: res.doneBytes ?? 0,
            totalBytes: res.totalBytes ?? null,
            canResume: Boolean(res.canResume),
            canPause: Boolean(res.canPause),
            ...(res.backend ? { backend: res.backend } : {}),
            ...(res.modelId ? { modelId: res.modelId } : {}),
            ...(res.candidateId ? { candidateId: res.candidateId } : {}),
            ...(res.variantId ? { variantId: res.variantId } : {}),
            ...(res.label ? { label: res.label } : {}),
            ...(res.reason ? { reason: res.reason } : {}),
          };
          setJobs((current) => {
            const previous = current.find((item) => item.jobId === jobId);
            const merged: HermesLocalRuntimeJob = {
              ...(previous?.kind && !updated.kind ? { kind: previous.kind } : {}),
              ...(previous?.label && !updated.label ? { label: previous.label } : {}),
              ...(previous?.candidateId && !updated.candidateId ? { candidateId: previous.candidateId } : {}),
              ...(previous?.variantId && !updated.variantId ? { variantId: previous.variantId } : {}),
              ...updated,
            };
            return mergeJobs(current, merged);
          });
          if (updated.state === "done") {
            anyDone = true;
            if (updated.kind === "assistant-auto-apply") {
              anyAutoApplied = true;
              setStatusMessage(
                `Auto applied ${updated.label ?? updated.modelId ?? "local model"}${
                  updated.backend ? ` on ${backendLabel(updated.backend)}` : ""
                }.`,
              );
            } else {
              setStatusMessage(
                updated.modelId
                  ? `Downloaded ${updated.modelId}. Choose it for a profile in Profiles or apply Auto to activate.`
                  : `Installed ${backendLabel(updated.backend)} engine.`,
              );
            }
          } else if (updated.state === "error") {
            setErrorMessage(updated.reason ?? "Local inference job failed.");
          }
        }
        if (anyDone && mountedRef.current) {
          await loadHostState();
          if (anyAutoApplied) onApplied?.();
        }
      } catch (err) {
        if (mountedRef.current) {
          setErrorMessage(err instanceof Error ? err.message : "Could not poll local inference progress.");
        }
      } finally {
        pollingRef.current = false;
      }
    };
    const timer = window.setInterval(() => {
      void poll();
    }, JOB_POLL_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [harness, loadHostState, onApplied, runningJobIds, runCommand]);

  async function withAction(action: string, work: () => Promise<void>) {
    if (busyAction) return;
    setBusyAction(action);
    setErrorMessage("");
    setStatusMessage("");
    try {
      await work();
    } catch (err) {
      if (mountedRef.current) {
        setErrorMessage(err instanceof Error ? err.message : "Local inference operation failed.");
      }
    } finally {
      if (mountedRef.current) setBusyAction(undefined);
    }
  }

  async function applyAuto(allowReplaceExplicit: boolean) {
    await withAction("apply", async () => {
      const raw = await runCommand({
        operation: "local_runtime_auto_apply",
        workload: "both",
        allowDownload: true,
        allowReplaceExplicit,
      });
      const result = asApplyResult(raw);
      if (result.code === "explicit_binding_preserved") {
        setPreservedBinding(result.currentBinding);
        setConfirmReplaceOpen(true);
        return;
      }
      if (result.status !== "ok") {
        setErrorMessage(result.reason ?? "Could not apply Auto local inference recommendation.");
        return;
      }
      if ((result.state === "installing" || result.state === "downloading") && result.jobId) {
        setJobs((current) => mergeJobs(current, {
          status: "ok",
          jobId: result.jobId!,
          state: "running",
          phase: result.state ?? "working",
          doneBytes: 0,
          totalBytes: null,
          canResume: false,
          canPause: true,
          backend: result.backend,
          modelId: result.modelId,
          candidateId: result.candidateId,
          variantId: result.variantId,
        }));
        setStatusMessage(
          result.state === "installing"
            ? `Installing ${backendLabel(result.backend)} engine for Auto…`
            : `Downloading ${result.modelId ?? "recommended model"} for Auto…`,
        );
        return;
      }
      setRecheckResult(undefined);
      await loadHostState();
      onApplied?.();
      setStatusMessage(
        `Auto applied ${result.modelId ?? "local model"} on ${backendLabel(result.backend)}${
          result.effectiveContext ? ` (${Math.round(result.effectiveContext / 1024)}K context)` : ""
        }.`,
      );
    });
  }

  async function recheckFit() {
    await withAction("recheck", async () => {
      const raw = await runCommand({ operation: "local_runtime_auto_recheck", workload: "both" });
      const result = asRecheckResult(raw);
      if (result.status !== "ok") {
        setErrorMessage(result.reason ?? "Could not recheck Auto hardware fit.");
        return;
      }
      setRecheckResult(result);
    });
  }

  async function installEngine(backend: HermesLocalRuntimeBackend) {
    await withAction(`install:${backend}`, async () => {
      const result = await runCommand({ operation: "local_runtime_install", backend });
      if (result.status !== "ok") {
        setErrorMessage(result.reason ?? `Could not install the ${backendLabel(backend)} engine.`);
        return;
      }
      if (result.jobId) {
        setJobs((current) => mergeJobs(current, {
          status: "ok",
          jobId: result.jobId!,
          state: "running",
          phase: "installing",
          doneBytes: 0,
          totalBytes: null,
          canResume: false,
          canPause: true,
          backend,
        }));
        setStatusMessage(`Installing ${backendLabel(backend)} engine…`);
      } else {
        await loadHostState();
        setStatusMessage(`${backendLabel(backend)} engine is already installed.`);
      }
    });
  }

  async function downloadModel(backend: HermesLocalRuntimeBackend, modelId: string) {
    const trimmedModel = modelId.trim();
    if (!trimmedModel) return;
    await withAction(`download:${trimmedModel}`, async () => {
      const result = await runCommand({ operation: "local_runtime_download", backend, modelId: trimmedModel });
      if (result.status !== "ok") {
        setErrorMessage(result.reason ?? `Could not download ${trimmedModel}.`);
        return;
      }
      if (result.jobId) {
        setJobs((current) => mergeJobs(current, {
          status: "ok",
          jobId: result.jobId!,
          state: "running",
          phase: "downloading",
          doneBytes: 0,
          totalBytes: null,
          canResume: false,
          canPause: true,
          backend,
          modelId: trimmedModel,
        }));
        setStatusMessage(`Downloading ${trimmedModel}…`);
      } else {
        await loadHostState();
        setStatusMessage(`${trimmedModel} is already downloaded.`);
      }
    });
  }

  async function selectModel(backend: HermesLocalRuntimeBackend, modelId: string) {
    await withAction(`select:${modelId}`, async () => {
      const result = await runCommand({ operation: "local_runtime_select", backend, modelId });
      if (result.status !== "ok") {
        setErrorMessage(result.reason ?? `Could not activate ${modelId}.`);
        return;
      }
      setRecheckResult(undefined);
      await loadHostState();
      onApplied?.();
      setStatusMessage(
        `Activated ${result.modelId ?? modelId} on ${backendLabel(result.backend ?? backend)}${
          result.effectiveContext ? ` (${Math.round(result.effectiveContext / 1024)}K context)` : ""
        }.`,
      );
    });
  }

  const hostSummary = planResult?.host ?? statusResult?.host;
  const availableBackends = statusResult?.availableBackends ?? [];
  const activeBackend = (selectedBackend || availableBackends.find(backend => backend !== "cpu") || availableBackends[0] || "") as HermesLocalRuntimeBackend | "";
  const recommended = planResult?.recommended ?? null;
  const disqualified = planResult?.disqualifiedCandidates ?? [];
  const otherQualified = recommended
    ? (planResult?.rankedCandidates ?? []).filter((candidate) => !(
      candidate.candidateId === recommended.candidateId
      && candidate.variantId === recommended.variantId
      && candidate.backend === recommended.backend
    ))
    : [];
  const stagedModels = statusResult?.models ?? [];
  const runtimeModel = stagedModels.find(model => model.modelId === runtimeModelId)
    ?? stagedModels.find(model => model.modelId === statusResult?.activeModelId) ?? stagedModels[0];
  const engineNeeded = statusResult?.installedBackends !== undefined
    && !statusResult.installedBackends.includes(activeBackend as HermesLocalRuntimeBackend);
  const autoStatus = statusResult?.auto?.status;
  const runningAutoJob = jobs.find((job) => job.state === "running" && job.kind === "assistant-auto-apply");
  const unsupported = statusResult?.status === "unsupported";
  const readyForHostControls = statusResult?.status === "ok" && !unsupported;

  const content = <>
      {loading && !statusResult ? (
        <SettingsRow
          title="Loading local models…"
          control={<Spinner />}
        />
      ) : unsupported ? (
        <SettingsRow
          title="Host local inference"
          description={statusResult.reason ?? "Hermes-managed local inference is unsupported on this host."}
          control={<Badge variant="secondary">Unsupported</Badge>}
        />
      ) : statusResult && statusResult.status !== "ok" ? (
        <Notice variant="error" title="Local inference unavailable">
          {errorMessage || statusResult.reason || "Could not load Hermes local runtime status."}
        </Notice>
      ) : readyForHostControls ? (
        <>
            <div className="grid gap-3">
              <SettingsRow
                title="Host hardware fit"
                description={formatHostHardwareSummary(hostSummary)}
                status={availableBackends.length > 0 ? `Supported backends: ${availableBackends.map(backendLabel).join(", ")}` : undefined}
              />
              <SettingsRow
                title="Local engine"
                description={formatEngineStatusSummary(statusResult)}
                control={
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={statusResult.running ? "success" : "secondary"}>
                      {statusResult.running ? "Running" : "Stopped"}
                    </Badge>
                    {autoStatus ? (
                      <Badge variant={autoStatusVariant(autoStatus)}>{autoStatusLabel(autoStatus)}</Badge>
                    ) : null}
                  </div>
                }
              />

              {statusResult.auto?.recheckRecommended || statusResult.auto?.status === "stale" ? (
                <Notice
                  variant="warning"
                  title="Memory or qualification recheck recommended"
                  action={
                    <Button size="sm" variant="outline" disabled={Boolean(busyAction)} onClick={() => void recheckFit()}>
                      {busyAction === "recheck" ? "Checking…" : "Recheck fit"}
                    </Button>
                  }
                >
                  Run an idle-boundary fit check to verify headroom for your active Auto model or see downgrade options.
                </Notice>
              ) : null}

              {recheckResult ? (
                <Notice
                  variant={recheckResult.fitOk ? "success" : "warning"}
                  title={recheckResult.fitOk ? "Auto selection still fits" : "Memory pressure detected"}
                  action={
                    !recheckResult.fitOk && recheckResult.recommendedDowngrade ? (
                      <Button size="sm" disabled={Boolean(busyAction)} onClick={() => void applyAuto(false)}>
                        Apply recommended downgrade
                      </Button>
                    ) : undefined
                  }
                >
                  <p>{recheckResult.reason}</p>
                  {typeof recheckResult.memoryHeadroomBytes === "number" ? (
                    <p className="mt-1 text-xs">
                      Estimated headroom: {formatBytes(recheckResult.memoryHeadroomBytes)}
                    </p>
                  ) : null}
                  {!recheckResult.fitOk && recheckResult.recommendedDowngrade ? (
                    <p className="mt-1 text-xs">
                      Recommended downgrade: {recheckResult.recommendedDowngrade.modelAlias} ({formatCandidateMetrics(recheckResult.recommendedDowngrade)})
                    </p>
                  ) : null}
                </Notice>
              ) : null}

              {recommended ? (
                <SettingsRow
                  title={`Auto recommendation · ${recommended.modelAlias}`}
                  description={recommended.reason ?? `Qualified ${recommended.modelId ?? recommended.variantId} with 64K context and verified tool calling.`}
                  status={formatCandidateMetrics(recommended)}
                  control={
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="outline" disabled={Boolean(busyAction)} onClick={() => void recheckFit()}>
                        {busyAction === "recheck" ? "Checking…" : "Recheck fit"}
                      </Button>
                      <Button size="sm" disabled={Boolean(busyAction) || Boolean(runningAutoJob)} onClick={() => void applyAuto(false)}>
                        {busyAction === "apply" ? "Applying…" : runningAutoJob ? "Setting up…" : "Apply Auto recommendation"}
                      </Button>
                    </div>
                  }
                />
              ) : planResult ? (
                <SettingsRow
                  title="No Auto candidate qualified"
                  description="No qualified Auto model fits this computer."
                  control={
                    <Button size="sm" variant="outline" disabled={Boolean(busyAction)} onClick={() => void recheckFit()}>
                      {busyAction === "recheck" ? "Checking…" : "Recheck fit"}
                    </Button>
                  }
                >
                  {disqualified.length > 0 ? (
                    <ul className="divide-y divide-border text-xs text-muted-foreground" aria-label="Disqualified Auto candidates">
                      {disqualified.map((candidate) => (
                        <li key={`${candidate.candidateId}:${candidate.variantId}:${candidate.backend ?? "none"}`} className="py-2 first:pt-0 last:pb-0">
                          <span className="font-medium text-foreground">{candidate.modelAlias}</span>
                          {" "}({candidate.variantId}): {candidate.blockers.map(formatBlocker).join("; ")}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </SettingsRow>
              ) : null}

              {otherQualified.length > 0 ? (
                <SettingsRow
                  title="Other qualified Auto candidates"
                  description="Other models that meet the Auto requirements."
                >
                  <ul className="grid gap-1.5 text-xs text-muted-foreground" aria-label="Other qualified Auto candidates">
                    {otherQualified.map((candidate) => (
                      <li key={`${candidate.candidateId}:${candidate.variantId}:${candidate.backend ?? "none"}`} className="rounded-lg border border-border px-3 py-2">
                        <span className="font-medium text-foreground">{candidate.modelAlias}</span>
                        {" · "}{formatCandidateMetrics(candidate)}
                      </li>
                    ))}
                  </ul>
                </SettingsRow>
              ) : null}

              <div className="grid gap-3 py-3 first:pt-0">
                <div className="grid gap-0.5">
                  <h3 className="text-sm font-medium">Backend engine</h3>
                  <p className="text-xs text-muted-foreground">Install a pinned Hermes llama.cpp backend.</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="w-56 min-w-0">
                    <SelectControl
                      label="Local inference backend"
                      value={activeBackend}
                      disabled={Boolean(busyAction) || availableBackends.length === 0}
                      onChange={(value) => setSelectedBackend(value as HermesLocalRuntimeBackend)}
                      options={availableBackends.map((backend) => ({ id: backend, label: backendLabel(backend) }))}
                    />
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={Boolean(busyAction) || !activeBackend}
                    onClick={() => { if (activeBackend) void installEngine(activeBackend); }}
                  >
                    Install engine
                  </Button>
                </div>
              </div>

              {runtimeModel ? <SettingsRow title="Runtime model"
                description="Set the host's default runtime model. Individual profiles have their own model settings."
                control={<div className="flex min-w-0 flex-wrap gap-2">
                  <SelectControl label="Runtime model" value={runtimeModel.modelId} onChange={setRuntimeModelId}
                    options={stagedModels.map(model => ({ id: model.modelId, label: model.modelId }))} />
                  <Button size="sm" variant="outline" disabled={Boolean(busyAction) || !activeBackend || engineNeeded}
                    onClick={() => { if (activeBackend) void selectModel(activeBackend, runtimeModel.modelId); }}>Use model</Button>
                </div>} /> : null}
              <div className="grid gap-2.5 py-3 last:pb-0">
                <form
                  className="flex min-w-0 flex-wrap gap-2 pt-1"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (activeBackend && manualModelId.trim()) {
                      void downloadModel(activeBackend, manualModelId);
                    }
                  }}
                >
                  <Input
                    aria-label="Catalog model ID to download"
                    placeholder="Exact Hermes catalog model ID"
                    className="min-w-0 flex-1"
                    value={manualModelId}
                    disabled={Boolean(busyAction) || !activeBackend}
                    onChange={(event) => setManualModelId(event.target.value)}
                  />
                  <Button
                    type="submit"
                    size="sm"
                    variant="outline"
                    disabled={Boolean(busyAction) || !activeBackend || engineNeeded || !manualModelId.trim()}
                  >
                    Download model
                  </Button>
                </form>
              </div>
            </div>

        </>
      ) : null}

      {errorMessage && readyForHostControls ? (
        <Notice variant="error" title="Local inference notice">{errorMessage}</Notice>
      ) : null}

      <SettingsFooter
        status={
          <span role="status" aria-live="polite" className="text-foreground">
            {busyAction ? "Updating local inference…" : statusMessage}
          </span>
        }
      >
        <Button variant="outline" size="sm" disabled={loading || Boolean(busyAction)} onClick={() => void loadHostState(true)}>
          Refresh
        </Button>
      </SettingsFooter>

      <AlertDialog open={confirmReplaceOpen} onOpenChange={setConfirmReplaceOpen}>
        <AlertDialogPopup size="sm">
          <DialogHeader className="pe-6">
            <DialogTitle>Replace explicit model selection?</DialogTitle>
            <DialogDescription>
              {preservedBinding?.modelId
                ? `This host currently uses explicit model ${preservedBinding.provider ? `${preservedBinding.provider}/` : ""}${preservedBinding.modelId}.`
                : "This host currently has an explicit Ollama, cloud, or custom model binding."}
              {" "}Applying Auto will replace the companion and General worker assignments with the qualified Auto local model.
            </DialogDescription>
          </DialogHeader>
          <DialogBody />
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirmReplaceOpen(false)}>
              Keep current model
            </Button>
            <Button
              onClick={() => {
                setConfirmReplaceOpen(false);
                void applyAuto(true);
              }}
            >
              Replace with Auto
            </Button>
          </DialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
  </>;
  return embedded ? content : <SettingsSection title="Local inference" aria-label="Local inference settings">{content}</SettingsSection>;
}
