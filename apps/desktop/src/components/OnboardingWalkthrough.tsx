import { motion, useReducedMotion } from "framer-motion";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  describeQwenAutoSetup,
  explainAutoSetup,
  type LocalHardware,
} from "@assistant/core/harness-fleet";
import { managedStrataStatus, planLocalSetup } from "../settings/strataSetup.js";
import type { DeviceRuntimeSnapshot } from "@assistant/core/browser";
import type { NativeReplicationStore } from "@assistant/core/conversation";
import { Button, Disclosure, SettingsGroup, StatusText, ToggleField } from "../design/index.js";
import { OnlineProviders } from "../settings/OnlineProviders.js";
import { ProviderPages } from "../settings/ProviderPages.js";
import type { SharedProviderKeys } from "../settings/sharedCloudProviders.js";
import { SetupActivity } from "./SetupActivity.js";
import { LocalVoiceSettings } from "./LocalVoiceSettings.js";
import {
  ONBOARDING_STEP_COPY,
  type OnboardingStepId,
} from "../onboarding/onboardingSteps.js";
import { runLocalAutoSetup } from "../onboarding/runLocalAutoSetup.js";
import type { DeviceRuntimeClient } from "../settings/deviceRuntimeClient.js";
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
  replicaChanged,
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
  replicaChanged?(): Promise<void>;
  sharedKeys?: SharedProviderKeys;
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

  const [strata, setStrata] = useState<{ supported: boolean }>();
  useEffect(() => {
    if (!client.local) return;
    let active = true;
    void managedStrataStatus().then(status => { if (active) setStrata(status); });
    return () => { active = false; };
  }, [client]);
  const { plan, plain } = useMemo(() => {
    const found = runtime?.hardware;
    if (!found) return { plan: undefined, plain: undefined };
    const hardware: LocalHardware = {
      memoryKind: found.memoryKind === "dedicated" || found.memoryKind === "unified" ? found.memoryKind : "host",
      gpuMemoryBytes: found.vramBytes ?? 0,
      totalMemoryBytes: found.ramBytes ?? 0,
    };
    const plan = planLocalSetup(hardware, client, strata);
    return { plan, plain: plan && explainAutoSetup(plan, hardware) };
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
    setMessage("Almost there…");
    void onApplyDefaults()
      .then(() => {
        if (!active) return;
        setMessage("All set.");
        onCompleteStep("defaults");
      })
      .catch(failure => {
        if (!active) return;
        setError(failure instanceof Error ? failure.message : String(failure));
        setBusy(false);
      });
    return () => { active = false; };
  }, [step]); // eslint-disable-line react-hooks/exhaustive-deps -- run once per defaults visit

  const reveal = (delay: number) => ({
    initial: reducedMotion ? false : { opacity: 0, y: 18, filter: "blur(12px)" },
    animate: { opacity: 1, y: 0, filter: "blur(0px)" },
    transition: { duration: reducedMotion ? 0 : 0.55, delay: reducedMotion ? 0 : delay, ease: easing },
  });

  async function runAutoLocal() {
    setBusy(true);
    setError("");
    try {
      await runLocalAutoSetup({
        client,
        snapshot: runtime,
        replica,
        onProgress: setMessage,
        onSnapshot: onRuntimeSnapshot,
      });
      setMessage("Your AI is ready.");
      onCompleteStep("models");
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

  function finishVoice(done: (step: OnboardingStepId) => void) {
    done("voice");
    onFinished();
  }

  return <div className="min-h-0 flex-1 overflow-y-auto" aria-label="Avatar setup">
    <div className="mx-auto flex min-h-full w-full max-w-[600px] flex-col justify-center gap-6 px-4 py-9 sm:px-8">
      <motion.div {...reveal(0.05)}>
        <p className="sr-only">Step {index + 1} of {total}</p>
        <div className="flex justify-center gap-2" aria-hidden="true">
          {Array.from({ length: total }, (_, i) => (
            <span key={i} className={`h-2 rounded-full transition-[width] motion-reduce:transition-none ${i === index ? "w-6 bg-primary" : i < index ? "w-2 bg-primary/60" : "w-2 bg-hover-strong"}`} />
          ))}
        </div>
      </motion.div>

      <motion.header className="grid justify-items-center gap-2 text-center" {...reveal(0.12)}>
        {index === 0 ? <img src="/apple-touch-icon.png" alt="" className="mb-2 size-20 rounded-2xl" /> : null}
        {index === 0 ? <p className="text-base text-muted-foreground">Hi{firstName ? ` ${firstName}` : ""}!</p> : null}
        <h2 className="text-[28px] font-semibold leading-tight tracking-[-0.02em] text-foreground">{copy.title}</h2>
        <p className="max-w-md text-balance text-base text-muted-foreground">{copy.description}</p>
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
          <div className="flex flex-wrap justify-center gap-2">
            <Button disabled={!canContinue || busy} onClick={continueFromInstall}>
              {canContinue ? "Continue" : setup?.state === "running" ? "Installing…" : "Waiting…"}
            </Button>
          </div>
        </> : null}

        {step === "models" ? <>
          {plan && plain ? <div className="grid gap-1 text-center text-sm" role="note">
            <p>{plain.quality} {plain.memory}</p>
            {plain.speed ? <p>{plain.speed}</p> : null}
            {plain.downloadGb ? <p className="text-muted-foreground">Downloads about {plain.downloadGb} GB once. You can keep using your computer meanwhile.</p> : null}
          </div> : <p className="text-center text-sm text-muted-foreground" role="note">
            {runtime?.hardware
              ? "This computer doesn’t have enough memory to run an AI model next to your other apps. Avatar works well with an online service instead."
              : "Checking what this computer can run…"}
          </p>}
          <div className="flex flex-wrap justify-center gap-2">
            {plan || !runtime?.hardware ? <Button disabled={!client.online || busy || !plan} onClick={() => void runAutoLocal()}>
              {busy ? "Setting up…" : "Set it up for me"}
            </Button> : null}
            <Button variant={plan || !runtime?.hardware ? "outline" : "default"} disabled={busy} onClick={() => setCloudOpen(value => !value)}>
              {cloudOpen ? "Hide online services" : "Use an online service instead"}
            </Button>
            {canContinue ? <Button variant="ghost" disabled={busy} onClick={() => onCompleteStep("models")}>
              {cloudOpen ? "Continue" : "Keep what I have"}
            </Button> : null}
          </div>
          {plan ? <Disclosure title="Technical details">
            <p className="text-xs text-muted-foreground">
              {describeQwenAutoSetup(plan)}: {plan.steps.map(item => `${item.model} on ${item.engine}, ${item.contextTokens / 1024}K context`).join("; ")}.
              Change models, engines and memory limits later in Settings → AI providers.
            </p>
          </Disclosure> : null}
          {cloudOpen && client.online ? <div className="min-w-0 rounded-xl bg-card p-4">
            <ProviderPages>
              <OnlineProviders manageModels={client.manageModels} sharedKeys={sharedKeys} replica={replica} replicaChanged={replicaChanged} useWhenConnected
                onSaved={() => { if (runtime) onRuntimeSnapshot?.(runtime); }} />
            </ProviderPages>
          </div> : null}
        </> : null}

        {step === "defaults" ? <>
          <StatusText role="status" className="text-center">{message || "Almost there…"}</StatusText>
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
          {signedIn ? <StatusText role="status">You’re signed in.</StatusText>
            : accountControl ? <div className="min-w-0">{accountControl}</div>
              : <StatusText role="note">Sign-in isn’t available in this version. Avatar still works on this computer.</StatusText>}
          <div className="flex justify-center">
            {signedIn ? <Button onClick={() => onCompleteStep("account")}>Continue</Button>
              : <Button variant={accountControl ? "ghost" : "default"} onClick={() => onSkipStep("account")}>{accountControl ? "Not now" : "Continue"}</Button>}
          </div>
        </> : null}

        {step === "voice" ? <>
          <LocalVoiceSettings installationAllowed={installationAllowed} model={ttsModel}
            onVoiceSelected={onVoiceSelected} />
          <SettingsGroup><ToggleField label="Read replies aloud" selected={ttsAutoRead} onChange={onAutoReadChange} /></SettingsGroup>
          <div className="flex flex-wrap justify-center gap-2">
            <Button onClick={() => finishVoice(onCompleteStep)}>Finish setup</Button>
            <Button variant="ghost" onClick={() => finishVoice(onSkipStep)}>Skip</Button>
          </div>
        </> : null}

        {message && step !== "defaults" ? <StatusText role="status">{message}</StatusText> : null}
        {error && step !== "defaults" ? <StatusText role="alert" tone="error">{error}</StatusText> : null}
      </motion.div>
    </div>
  </div>;
}
