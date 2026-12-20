import {
  AlertCircle,
  Check,
  ChevronRight,
  Database,
  LoaderCircle,
  Settings,
  Sparkles,
  Volume2,
  Wrench,
} from "lucide-react";
import { useState } from "react";
import {
  ActionPopover,
  Badge,
  Button,
} from "@assistant/ui";
import { Select as HeroSelect } from "@heroui/react/select";
import { ListBox as HeroListBox } from "@heroui/react/list-box";
import { Switch as HeroSwitch } from "@heroui/react/switch";
import {
  KITTEN_TTS_MODEL,
  type KittenVoice,
  type LocalTtsState,
  type TtsModelId,
} from "@assistant/core/browser";
import type { DesktopUiState } from "../uiState.js";
import type { NativeFabricStatus } from "../tauriBridge.js";
import { SetupActivity } from "./SetupActivity.js";

export type AssistantDisplayStatus =
  | "starting"
  | "setup"
  | "installing"
  | "ready"
  | "running"
  | "error";

export function assistantDisplayStatus({
  state,
  modelReady,
  modelChecking = false,
  preparing,
  running,
  error = false,
}: {
  state: DesktopUiState;
  modelReady: boolean;
  modelChecking?: boolean;
  preparing: boolean;
  running: boolean;
  error?: boolean;
}): AssistantDisplayStatus {
  if (error || state.hermesStatus === "error") return "error";
  if (preparing || state.hermesStatus === "installing") {
    return "installing";
  }
  if (state.hermesStatus === "checking") return "starting";
  if (state.hermesStatus !== "ready") return "setup";
  if (modelChecking) return "starting";
  if (!modelReady) return "setup";
  return running ? "running" : "ready";
}

const STATUS_PRESENTATION: Record<
  AssistantDisplayStatus,
  {
    label: string;
    description: string;
    icon: typeof Sparkles;
    className: string;
  }
> = {
  starting: {
    label: "Starting",
    description: "Checking the assistant on this device.",
    icon: LoaderCircle,
    className: "text-muted-foreground",
  },
  setup: {
    label: "Set up",
    description: "A quick local setup is needed before you can chat.",
    icon: Wrench,
    className: "text-amber-600 dark:text-amber-300",
  },
  installing: {
    label: "Installing",
    description: "Preparing the assistant on this device.",
    icon: LoaderCircle,
    className: "text-accent-ink",
  },
  ready: {
    label: "Ready",
    description: "Your assistant is ready for a message.",
    icon: Check,
    className: "text-emerald-600 dark:text-emerald-300",
  },
  running: {
    label: "Running",
    description: "Your assistant is working on a reply.",
    icon: Sparkles,
    className: "text-accent-ink",
  },
  error: {
    label: "Needs attention",
    description: "The assistant could not finish starting.",
    icon: AlertCircle,
    className: "text-destructive",
  },
};

export function CompactSelect({ label, value, options, disabled, onChange }: {
  label: string;
  value: string;
  options: readonly { value: string; label: string; disabled?: boolean }[];
  disabled?: boolean;
  onChange(value: string): void;
}) {
  return <HeroSelect.Root
    aria-label={label}
    className="assistant-status-select"
    selectedKey={value}
    isDisabled={disabled}
    onSelectionChange={(key: string | number | null) => { if (key != null) onChange(String(key)); }}
    fullWidth
  >
    <HeroSelect.Trigger>
      <HeroSelect.Value />
      <HeroSelect.Indicator />
    </HeroSelect.Trigger>
    <HeroSelect.Popover placement="bottom start" className="assistant-status-select-popover">
      <HeroListBox aria-label={label}>
        {options.map((option) => <HeroListBox.Item key={option.value} id={option.value} textValue={option.label} isDisabled={option.disabled}>{option.label}</HeroListBox.Item>)}
      </HeroListBox>
    </HeroSelect.Popover>
  </HeroSelect.Root>;
}

export function HarnessStatus({
  state,
  modelReady,
  preparing,
  running,
  error,
  fabricStatus,
  tts,
  onModelChange,
  onPrepare,
  onTtsModelChange,
  onTtsVoiceChange,
  onTtsSpeedChange,
  onTtsAutoReadChange,
  onOpenDiagnostics,
  onInspectTools,
}: {
  state: DesktopUiState;
  modelReady: boolean;
  preparing: boolean;
  running: boolean;
  error: boolean;
  fabricStatus: NativeFabricStatus | null;
  tts: {
    model: TtsModelId;
    voice: KittenVoice;
    speed: number;
    autoRead: boolean;
    state: LocalTtsState;
  };
  onModelChange(model: string): void;
  onPrepare(): void;
  onTtsModelChange(model: TtsModelId): void;
  onTtsVoiceChange(voice: KittenVoice): void;
  onTtsSpeedChange(speed: number): void;
  onTtsAutoReadChange(enabled: boolean): void;
  onOpenDiagnostics(): void;
  onInspectTools(): void;
}) {
  const [open, setOpen] = useState(false);
  const status = assistantDisplayStatus({ state, modelReady, preparing, running, error });
  const presentation = STATUS_PRESENTATION[status];
  const StatusIcon = presentation.icon;
  const toolsReady = fabricStatus?.databaseOk === true && fabricStatus.auditChainOk === true;
  const setupAction = status === "setup"
    ? state.modelProvider === "external" ? "Check local server" : "Set up assistant"
    : status === "error"
      ? "Try again"
      : "Check again";

  return (
    <ActionPopover
      open={open}
      onOpenChange={setOpen}
      label={`Avatar status: ${presentation.label}`}
      heading="Avatar"
      triggerClassName="h-9 min-h-9 w-auto min-w-0 gap-2 rounded-lg bg-secondary/70 px-3 text-xs font-medium"
      trigger={(
        <>
          <StatusIcon
            className={`size-3.5 ${presentation.className} ${status === "starting" || status === "installing" ? "motion-safe:animate-spin" : ""}`}
            aria-hidden="true"
          />
          <span>{presentation.label}</span>
          <ChevronRight className="size-3 text-muted-foreground" aria-hidden="true" />
        </>
      )}
      className="w-[min(20rem,calc(100vw-1.5rem))] max-h-[min(36rem,calc(100vh-5rem))] overflow-y-auto p-1"
    >
      <div className="flex items-start gap-2 border-b border-border px-2.5 py-2">
        <span className="grid size-7 shrink-0 place-items-center rounded-control bg-secondary">
          <StatusIcon className={`size-3.5 ${presentation.className}`} aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <strong className="block text-[13px] leading-4">{presentation.label}</strong>
          <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">{presentation.description}</p>
        </div>
      </div>

      {status !== "ready" && status !== "running" ? (
        <Button className="mt-1 h-8 min-h-8 w-full justify-start px-2 text-[12px]" type="button" disabled={preparing} aria-busy={preparing} onClick={onPrepare}>
          {preparing ? <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" /> : <Sparkles className="size-3.5" aria-hidden="true" />}
          {setupAction}
        </Button>
      ) : null}

      <section className="px-2.5 py-2" aria-label="Avatar preferences">
        <label className="block text-[11px] font-medium text-muted-foreground">Model</label>
        <div className="mt-1">
          <CompactSelect
            label="Local LLM"
            value={state.selectedModel}
            onChange={onModelChange}
            options={state.models.map((model) => ({
              value: model.id,
              label: `${model.label}${model.recommended ? " (recommended)" : ""}${state.systemMemoryGb !== undefined && model.minimumMemoryGb > state.systemMemoryGb ? ` — needs ${model.minimumMemoryGb}+ GB` : ""}`,
              disabled: (state.modelProvider === "external" && !model.available)
                || (state.systemMemoryGb !== undefined && model.minimumMemoryGb > state.systemMemoryGb),
            }))}
          />
        </div>
        {state.selectedModel === "qwen3.5:0.8b" ? (
          <p className="mt-1.5 text-[11px] leading-4 text-muted-foreground">
            0.8B keeps memory use low, but may miss tool calls. Choose a larger model for computer use and longer agent tasks.
          </p>
        ) : null}
        {state.modelProvider === "external" ? (
          <p className="mt-1.5 text-[11px] leading-4 text-muted-foreground">
            Start the configured local model server, then check again. Bonsai 2 needs PrismML’s runtime.
          </p>
        ) : null}

        <div className="mt-3 flex items-center gap-1.5 border-t border-border pt-2">
          <Volume2 className="size-3.5 text-muted-foreground" aria-hidden="true" />
          <strong className="text-[12px] font-medium">Voice</strong>
          {tts.state.phase === "playing" ? <Badge className="ml-auto min-h-5 text-[10px]">Speaking</Badge> : null}
        </div>
        <div className="mt-2 grid grid-cols-2 gap-x-2 gap-y-2">
          <div className="min-w-0"><span className="mb-1 block text-[11px] text-muted-foreground">Quality</span>
            <CompactSelect label="Speech quality" value={tts.model} onChange={(value) => onTtsModelChange(value as TtsModelId)} options={[{ value: "pocket", label: "Pocket · built-in" }, { value: "omnivoice", label: "OmniVoice · your clip" }, { value: "kitten", label: "Fast" }, { value: "kokoro", label: "High quality" }]} />
          </div>
          <div className="min-w-0"><span className="mb-1 block text-[11px] text-muted-foreground">Voice</span>
            <CompactSelect label="Speech voice" value={tts.voice} disabled={tts.model !== "kitten"} onChange={(value) => onTtsVoiceChange(value as KittenVoice)} options={tts.model === "omnivoice" || tts.model === "pocket" ? [{ value: tts.voice, label: tts.model === "pocket" ? "Built-in voice" : "Your reference" }] : KITTEN_TTS_MODEL.voices.map((voice) => ({ value: voice, label: voice }))} />
          </div>
          <div className="min-w-0"><span className="mb-1 block text-[11px] text-muted-foreground">Speed</span>
            <CompactSelect label="Speech speed" value={String(tts.speed)} onChange={(value) => onTtsSpeedChange(Number(value))} options={[0.75, 1, 1.25, 1.5].map((speed) => ({ value: String(speed), label: `${speed}×` }))} />
          </div>
          <div className="flex items-end pb-1">
            <HeroSwitch.Root size="sm" isSelected={tts.autoRead} onChange={onTtsAutoReadChange} aria-label="Auto-read responses" className="w-full">
              <HeroSwitch.Content className="flex min-h-8 items-center gap-2 text-[11px] text-ink">
                <HeroSwitch.Control><HeroSwitch.Thumb /></HeroSwitch.Control>
                <span>Auto-read</span>
              </HeroSwitch.Content>
            </HeroSwitch.Root>
          </div>
        </div>
        {tts.state.phase === "downloading" ? (
          <p className="mt-2 text-[11px] text-muted-foreground" aria-live="polite">Preparing voice{tts.state.totalBytes ? ` · ${Math.round(((tts.state.currentBytes ?? 0) / tts.state.totalBytes) * 100)}%` : "…"}</p>
        ) : null}
      </section>

      <details className="border-t border-border px-1" onToggle={(event) => {
        if (event.currentTarget.open) onInspectTools();
      }}>
        <summary className="flex min-h-8 cursor-pointer list-none items-center gap-2 rounded-control px-2 text-[12px] font-medium hover:bg-secondary">
          <Settings className="size-3.5 text-muted-foreground" aria-hidden="true" />
          Advanced
          <Badge className="ml-auto min-h-5 text-[10px]">{fabricStatus ? toolsReady ? `${fabricStatus.activeTools} extra tools` : "Extra tools need attention" : "Extra tools"}</Badge>
        </summary>
        <div className="px-1 pb-1">
          <SetupActivity logs={state.llmSetupLogs} />
          <Button type="button" variant="ghost" className="h-8 min-h-8 w-full justify-start px-2 text-[12px]" onClick={() => { setOpen(false); onOpenDiagnostics(); }}>
            <Database className="size-3.5" aria-hidden="true" />Diagnostics
          </Button>
          {(status === "ready" || status === "running") ? (
            <Button type="button" variant="ghost" className="h-8 min-h-8 w-full justify-start px-2 text-[12px]" onClick={onPrepare}>
              <Check className="size-3.5" aria-hidden="true" />{setupAction}
            </Button>
          ) : null}
        </div>
      </details>
    </ActionPopover>
  );
}
