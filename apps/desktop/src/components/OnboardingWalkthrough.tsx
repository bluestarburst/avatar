import { motion, useReducedMotion } from "framer-motion";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  describeQwenAutoSetup,
  DEFAULT_MAX_VRAM_PERCENT,
} from "@assistant/core/harness-fleet";
import { managedStrataStatus, planLocalSetup } from "../settings/strataSetup.js";
import type { DeviceRuntimeSnapshot } from "@assistant/core/browser";
import type { NativeReplicationStore } from "@assistant/core/conversation";
import { Button, SettingsRow, StatusText, ToggleField } from "../design/index.js";
import { AiModelsSettings } from "./AiModelsSettings.js";
import { SetupActivity } from "./SetupActivity.js";
import { LocalVoiceSettings } from "./LocalVoiceSettings.js";
import {
  ONBOARDING_STEP_COPY,
  type OnboardingStepId,
} from "../onboarding/onboardingSteps.js";
import { runLocalAutoSetup } from "../onboarding/runLocalAutoSetup.js";
import type { DeviceRuntimeClient } from "../settings/deviceRuntimeClient.js";
import { configureDeveloperApi, getDeveloperApiStatus } from "../tauriBridge.js";
import type { NativeSetupStatus, NativeComponentDownload, NativeOllamaProgress } from "../tauriBridge.js";

const easing = [0.16, 1, 0.3, 1] as const;

export function OnboardingWalkthrough({
  step,
  index,
  total,
  canContinue,
  firstName,
  setup,
  download,
  modelDownload,
  setupRetrying,
  setupRetryError,
  onRetrySetup,
  client,
  runtime,
  onRuntimeSnapshot,
  replica,
  sharedKeys,
  accountControl,
  signedIn,
  ttsModel,
  ttsAutoRead,
  installationAllowed,
  onVoiceSelected,
  onAutoReadChange,
  onApplyDefaults,
  onCompleteStep,
  onSkipStep,
  onFinished,
}: {
  step: OnboardingStepId;
  index: number;
  total: number;
  canContinue: boolean;
  firstName?: string;
  setup: NativeSetupStatus | null;
  download?: NativeComponentDownload;
  modelDownload?: NativeOllamaProgress;
  setupRetrying: boolean;
  setupRetryError?: string;
  onRetrySetup(): void;
  client: DeviceRuntimeClient;
  runtime: DeviceRuntimeSnapshot | null;
  onRuntimeSnapshot?(snapshot: DeviceRuntimeSnapshot): void;
  replica?: Pick<NativeReplicationStore, "modelConfigs" | "putModelConfig">;
  sharedKeys?: unknown;
  accountControl?: ReactNode;
  signedIn: boolean;
  ttsModel: "pocket" | "omnivoice";
  ttsAutoRead: boolean;
  installationAllowed: boolean;
  onVoiceSelected(model: "pocket" | "omnivoice"): void;
  onAutoReadChange(enabled: boolean): void;
  onApplyDefaults(): Promise<void>;
  onCompleteStep(step: OnboardingStepId): void;
  onSkipStep(step: OnboardingStepId): void;
  onFinished(): void;
}) {
  const reducedMotion = useReducedMotion();
  const copy = ONBOARDING_STEP_COPY[step];
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [cloudOpen, setCloudOpen] = useState(false);
  const [developerEnabled, setDeveloperEnabled] = useState(false);

  const [strata, setStrata] = useState<{ supported: boolean }>();
  useEffect(() => {
    if (!client.local) return;
    let active = true;
    void managedStrataStatus().then(status => { if (active) setStrata(status); });
    return () => { active = false; };
  }, [client]);
  const plan = useMemo(() => {
    const hardware = runtime?.hardware;
    if (!hardware) return undefined;
    return planLocalSetup({
      memoryKind: hardware.memoryKind === "dedicated" || hardware.memoryKind === "unified" ? hardware.memoryKind : "host",
      gpuMemoryBytes: hardware.vramBytes ?? 0,
      totalMemoryBytes: hardware.ramBytes ?? 0,
    }, client, strata);
  }, [runtime?.hardware, client, strata]);

  useEffect(() => {
    setBusy(false);
    setMessage("");
    setError("");
    setCloudOpen(false);
  }, [step]);

  useEffect(() => {
    if (step !== "defaults" || busy) return;
    let active = true;
    setBusy(true);
    setMessage("Applying profiles and hardware defaults…");
    void onApplyDefaults()
      .then(() => {
        if (!active) return;
        setMessage("Defaults are ready.");
        onCompleteStep("defaults");
      })
      .catch(failure => {
        if (!active) return;
        setError(failure instanceof Error ? failure.message : String(failure));
        setBusy(false);
      });
    return () => { active = false; };
  }, [step]); // eslint-disable-line react-hooks/exhaustive-deps -- run once per defaults visit

  useEffect(() => {
    if (step !== "developerApi") return;
    void Promise.resolve(getDeveloperApiStatus()).then(status => {
      setDeveloperEnabled(Boolean(status?.snapshot?.settings.enabled));
    }).catch(() => setDeveloperEnabled(false));
  }, [step]);

  const reveal = (delay: number) => ({
    initial: reducedMotion ? false : { opacity: 0, y: 18, filter: "blur(12px)" },
    animate: { opacity: 1, y: 0, filter: "blur(0px)" },
    transition: { duration: reducedMotion ? 0 : 0.55, delay: reducedMotion ? 0 : delay, ease: easing },
  });

  async function runAutoLocal() {
    setBusy(true);
    setError("");
    try {
      const result = await runLocalAutoSetup({
        client,
        snapshot: runtime,
        replica,
        onProgress: setMessage,
        onSnapshot: onRuntimeSnapshot,
      });
      setMessage(`Ready: ${result.summary}`);
      onCompleteStep("models");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  async function enableDeveloperApi() {
    setBusy(true);
    setError("");
    try {
      const status = await getDeveloperApiStatus();
      if (!status?.snapshot) throw new Error("The Developer API is unavailable on this computer.");
      const models = status.availableModels.slice(0, 3);
      const next = await configureDeveloperApi({
        ...status.snapshot.settings,
        enabled: true,
        models: models.length ? models : status.snapshot.settings.models,
      });
      setDeveloperEnabled(Boolean(next?.snapshot?.settings.enabled));
      setMessage(models.length
        ? `External API enabled with ${models.length} shared model${models.length === 1 ? "" : "s"}.`
        : "External API enabled. Share a model from Settings when one is installed.");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  function continueFromInstall() {
    if (!canContinue) return;
    onCompleteStep("install");
  }

  function finishOptional(id: OnboardingStepId) {
    onCompleteStep(id);
    if (id === "developerApi") onFinished();
  }

  return <div className="min-h-0 flex-1 overflow-y-auto" aria-label="Avatar setup">
    <div className="mx-auto flex min-h-full w-full max-w-[720px] flex-col justify-center gap-6 px-4 py-9 sm:px-8">
      <motion.div {...reveal(0.05)}>
        <p className="text-sm text-muted-foreground">Step {index + 1} of {total}</p>
        <div className="mt-2 flex gap-1.5" aria-hidden="true">
          {Array.from({ length: total }, (_, i) => (
            <span key={i} className={`h-1.5 flex-1 rounded-full ${i <= index ? "bg-foreground" : "bg-border"}`} />
          ))}
        </div>
      </motion.div>

      <motion.header className="grid gap-2" {...reveal(0.12)}>
        <h2 className="text-[26px] font-normal leading-[1.25] tracking-[-0.02em] text-foreground">
          <span className="block text-muted-foreground">Hello{firstName ? ` ${firstName}` : ""}.</span>
          <span className="block">{copy.title}</span>
        </h2>
        <p className="max-w-xl text-sm text-muted-foreground">{copy.description}</p>
      </motion.header>

      <motion.div className="grid min-w-0 gap-4" {...reveal(0.2)} key={step}>
        {step === "install" ? <>
          <SetupActivity logs={[]} setup={setup} nativeDiagnostics liveRuntimeProgress
            download={download?.component && download.completed != null
              ? { component: download.component, completed: download.completed, total: download.total ?? undefined }
              : undefined}
            modelDownload={modelDownload?.model && typeof modelDownload.completed === "number"
              ? modelDownload
              : undefined}
            message={!setup ? "Reading setup status…" : undefined}
            onRetry={setup?.state === "ready" ? undefined : () => onRetrySetup()}
            retrying={setupRetrying} retryError={setupRetryError} />
          {runtime?.hardware ? <p className="px-1 text-xs text-muted-foreground" role="note">
            Detected {runtime.hardware.gpu ?? "this computer"}
            {runtime.hardware.ramBytes ? ` · ${(runtime.hardware.ramBytes / 1024 ** 3).toFixed(0)} GB RAM` : ""}
            {runtime.hardware.vramBytes ? ` · ${(runtime.hardware.vramBytes / 1024 ** 3).toFixed(0)} GB VRAM` : ""}
            {` · GPU models leave about ${100 - DEFAULT_MAX_VRAM_PERCENT}% free for other apps by default`}
          </p> : null}
          <div className="flex flex-wrap gap-2">
            <Button disabled={!canContinue || busy} onClick={continueFromInstall}>
              {canContinue ? "Continue" : setup?.state === "running" ? "Still installing…" : "Waiting for Hermes…"}
            </Button>
          </div>
        </> : null}

        {step === "models" ? <>
          {plan ? <p className="text-sm text-muted-foreground" role="note">
            Recommended for this computer: {describeQwenAutoSetup(plan)}
          </p> : <p className="text-sm text-muted-foreground" role="note">
            No local plan fits yet. Connect a cloud provider to continue.
          </p>}
          <div className="flex flex-wrap gap-2">
            <Button disabled={!client.online || busy || !plan} onClick={() => void runAutoLocal()}>
              {busy ? "Setting up…" : "Set up local models"}
            </Button>
            <Button variant="outline" disabled={busy} onClick={() => setCloudOpen(value => !value)}>
              {cloudOpen ? "Hide cloud providers" : "Connect a cloud provider"}
            </Button>
            {canContinue ? <Button variant="ghost" disabled={busy} onClick={() => onCompleteStep("models")}>
              Continue with current models
            </Button> : null}
          </div>
          {cloudOpen && client.online ? <div className="min-w-0 rounded-xl border border-border p-3">
            <AiModelsSettings harness={{ manageModels: client.manageModels }} sharedKeys={sharedKeys as never}
              enginesShownElsewhere onSaved={() => onRuntimeSnapshot?.(runtime as DeviceRuntimeSnapshot)} />
          </div> : null}
        </> : null}

        {step === "defaults" ? <>
          <StatusText role="status">{message || "Applying defaults…"}</StatusText>
          {error ? <div className="flex flex-wrap items-center gap-2">
            <StatusText role="alert" tone="error">{error}</StatusText>
            <Button size="sm" onClick={() => {
              setError("");
              setBusy(true);
              void onApplyDefaults()
                .then(() => onCompleteStep("defaults"))
                .catch(failure => {
                  setError(failure instanceof Error ? failure.message : String(failure));
                  setBusy(false);
                });
            }}>Retry</Button>
          </div> : null}
        </> : null}

        {step === "account" ? <>
          {signedIn ? <StatusText role="status">You are signed in. Other enrolled computers can reach this one when they are online.</StatusText>
            : accountControl ? <div className="min-w-0 rounded-xl border border-border p-3">{accountControl}</div>
              : <StatusText role="note">Account sign-in is unavailable in this build. You can continue using Avatar on this computer.</StatusText>}
          <div>
            {signedIn ? <Button onClick={() => onCompleteStep("account")}>Continue</Button>
              : <Button variant={accountControl ? "ghost" : "default"} onClick={() => onSkipStep("account")}>Continue without signing in</Button>}
          </div>
        </> : null}

        {step === "voice" ? <>
          <LocalVoiceSettings installationAllowed={installationAllowed} model={ttsModel}
            onVoiceSelected={onVoiceSelected} />
          <SettingsRow title="Read replies aloud"
            control={<ToggleField label="Read replies aloud" selected={ttsAutoRead} onChange={onAutoReadChange} />} />
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => finishOptional("voice")}>Continue</Button>
            <Button variant="ghost" onClick={() => onSkipStep("voice")}>Skip</Button>
          </div>
        </> : null}

        {step === "developerApi" ? <>
          <p className="text-sm text-muted-foreground">
            Avatar chat already uses Hermes ACP. Enabling the external API lets other tools on this computer call shared local models with a key. OpenCode ACP stays optional under Computer & runtimes.
          </p>
          <ToggleField label="Enable external API on this computer"
            description={developerEnabled ? "Enabled. Finish setup, then manage keys in Settings → Developer API." : "Off by default. Optional for other LLM tools on this computer."}
            selected={developerEnabled}
            onChange={value => {
              if (value) void enableDeveloperApi();
              else setDeveloperEnabled(false);
            }} />
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy} onClick={() => finishOptional("developerApi")}>Finish setup</Button>
            <Button variant="ghost" disabled={busy} onClick={() => { onSkipStep("developerApi"); onFinished(); }}>Skip</Button>
          </div>
        </> : null}

        {message && step !== "defaults" ? <StatusText role="status">{message}</StatusText> : null}
        {error && step !== "defaults" ? <StatusText role="alert" tone="error">{error}</StatusText> : null}
      </motion.div>
    </div>
  </div>;
}
