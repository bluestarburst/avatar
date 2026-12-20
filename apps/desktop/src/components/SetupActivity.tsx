import { desktopModelCatalog } from "../uiState.js";
import { ChevronRight, Download, RefreshCw, Settings, X } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { Button, Spinner, StatusText, cn } from "../design/index.js";
import { exportAssistantSetupDiagnostics, isTauriEnvironment } from "../tauriBridge.js";
import type { DesktopUiState } from "../uiState.js";
import type { NativeSetupStatus, NativeComponentDownload, NativeOllamaProgress } from "../tauriBridge.js";

const stages = ["preparing", "components", "model", "checking", "ready"];
function modelLabel(model: string): string {
  return desktopModelCatalog.find(entry => entry.id === model)?.label ?? model;
}

/** Presentation only. The native owner survives authentication and WebView changes. */
export function SetupActivity({ nativeDiagnostics = true, liveRuntimeProgress = false, logs, setup, download, modelDownload, onRetry, onConfigureModels, onDismiss, message, retrying, retryError }: {
  nativeDiagnostics?: boolean;
  liveRuntimeProgress?: boolean;
  logs: DesktopUiState["llmSetupLogs"];
  setup?: Omit<NativeSetupStatus, "version" | "verification"> | null;
  download?: NativeComponentDownload;
  modelDownload?: NativeOllamaProgress;
  onRetry?(): void;
  onConfigureModels?(): void;
  onDismiss?(): void;
  message?: string;
  retrying?: boolean;
  retryError?: string;
}) {
  const [saving, setSaving] = useState(false);
  const [exportFeedback, setExportFeedback] = useState<string>();
  if (!setup && logs.length === 0 && !onRetry && !message) return null;
  const error = setup?.state === "error" || Boolean(retryError);
  const running = setup?.state === "running";
  const activeModelDownload = (liveRuntimeProgress || (setup?.stage === "model" && modelDownload?.model === setup.model)) && modelDownload
    && typeof modelDownload.completed === "number" && Number.isFinite(modelDownload.completed) && modelDownload.completed >= 0 ? modelDownload : undefined;
  const downloadDiagnostics = async () => {
    if (nativeDiagnostics && isTauriEnvironment()) {
      setSaving(true); setExportFeedback(undefined);
      try {
        const saved = await exportAssistantSetupDiagnostics();
        setExportFeedback(saved ? "Diagnostics saved." : "Save cancelled.");
      } catch { setExportFeedback("Could not save diagnostics. Try another location."); }
      finally { setSaving(false); }
      return;
    }
    const blob = new Blob([JSON.stringify({ setup, download, modelDownload: activeModelDownload, logs: logs.map(({ at, level, text }) => ({ at, level, text })) }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a"); link.href = url; link.download = "avatar-setup-diagnostics.json"; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const progress = setup && !error ? Math.max(0, stages.indexOf(setup.stage)) : 0;
  return <section aria-label="Avatar setup" data-slot="setup-activity" className="flex min-w-0 max-h-[var(--assistant-setup-max-height,calc(100dvh-3rem-env(safe-area-inset-top)-env(safe-area-inset-bottom)))] flex-col overflow-hidden rounded-xl border border-border bg-card text-sm text-foreground shadow-popover">
    <header className="flex min-w-0 shrink-0 items-start justify-between gap-2 px-4 pt-3.5 pb-3">
      <div className="grid min-w-0 gap-0.5">
        <h2 className="flex items-center gap-2 text-sm font-semibold leading-5 [overflow-wrap:anywhere]">{running ? <Spinner className="text-foreground" /> : null}{message ?? setup?.message ?? "Preparing assistant"}</h2>
        {setup?.model ? <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{modelLabel(setup.model)}</p> : null}
      </div>
      {onDismiss ? <Button variant="ghost-muted" size="icon-sm" aria-label="Hide setup" className="-me-1 -mt-1 shrink-0" onClick={onDismiss}><X aria-hidden="true" /></Button> : null}
    </header>
    <div className="grid min-h-0 gap-3 overflow-y-auto overscroll-contain px-4 pb-3">
      {(liveRuntimeProgress || setup?.stage === "components") && download ? <StatusText role="status">{download.component}: {(download.completed / 1_000_000).toFixed(0)} MB{download.total ? ` of ${(download.total / 1_000_000).toFixed(0)} MB` : ""}</StatusText> : null}
      {activeModelDownload ? <StatusText role="status">Model download: {(activeModelDownload.completed! / 1_000_000).toFixed(0)} MB{typeof activeModelDownload.total === "number" && Number.isFinite(activeModelDownload.total) && activeModelDownload.total > 0 ? ` of ${(activeModelDownload.total / 1_000_000).toFixed(0)} MB` : ""}</StatusText> : null}
      {setup && !error && setup.state !== "idle" ? <SetupProgress label={setup.state === "ready" ? "Verified assistant turn" : "Preparing your assistant"} value={progress} max={4} /> : null}
      {error ? <StatusText role="alert" tone="error" className="text-sm">{retryError ?? (setup?.message?.includes("sign-in") || setup?.message?.includes("Nous") || setup?.message?.includes("provider")
        ? setup.message
        : "Setup paused. Your completed downloads and settings are kept. If the model provider sign-in expired, open Profiles & models to sign in again or choose another model.")}</StatusText> : null}
      <SetupDetails>
        {setup?.doctor?.checkedAt ? <StatusText>Native checks from {new Date(setup.doctor.checkedAt * 1000).toLocaleString()}</StatusText> : null}
        {setup?.doctor?.configurationMigrationIncomplete ? <StatusText>Native configuration migration is incomplete.</StatusText> : null}
        {setup?.doctor?.profiles.map(profile => {
          const issues = profile.checks.reduce((sum, check) => sum + check.issues + check.manualIssues, 0);
          const warnings = profile.checks.reduce((sum, check) => sum + check.warnings, 0);
          const failures = profile.checks.filter(check => check.status === "error" || check.failures > 0).length;
          return <div key={profile.profile} className="grid min-w-0 gap-0.5">
            <p className="break-words">Hermes {profile.profile}: {profile.status}</p>
            {profile.checks.length > 0 ? <StatusText>{issues} {issues === 1 ? "issue" : "issues"} · {warnings} {warnings === 1 ? "warning" : "warnings"} · {failures} failed checks</StatusText> :
              <StatusText>The native diagnostic check did not complete. Readiness is checked separately.</StatusText>}
          </div>;
        })}
        {setup?.findings.map((finding, index) => <StatusText key={index}>{finding}</StatusText>)}
        {logs.length > 0 ? <ol className="grid min-w-0 gap-0.5 text-xs text-muted-foreground" aria-live="polite">
          {logs.map(entry => <li key={entry.id} className="[overflow-wrap:anywhere]"><time className="tabular-nums">{new Date(entry.at).toLocaleTimeString()}</time> · {entry.text}</li>)}
        </ol> : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" disabled={saving} onClick={() => void downloadDiagnostics()}><Download aria-hidden="true" />{saving ? "Saving diagnostics…" : "Download diagnostics"}</Button>
          {exportFeedback ? <StatusText role="status">{exportFeedback}</StatusText> : null}
        </div>
      </SetupDetails>
    </div>
    {(onConfigureModels || (!running && onRetry)) ? <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border bg-secondary px-4 py-2.5">
      {onConfigureModels ? <Button variant="ghost" onClick={onConfigureModels}><Settings aria-hidden="true" />Local engine settings</Button> : null}
      {!running && onRetry ? <Button variant={error ? "default" : "secondary"} disabled={retrying} onClick={onRetry}><RefreshCw aria-hidden="true" />{retrying ? "Starting setup…" : error ? "Retry setup" : "Set up assistant"}</Button> : null}
    </footer> : null}
  </section>;
}

function SetupProgress({ label, value, max }: { label: string; value: number; max: number }) {
  const id = useId();
  return <div className="grid gap-1.5">
    <div className="flex items-center justify-between gap-2 text-xs"><span id={id} className="font-medium text-foreground">{label}</span><span className="tabular-nums text-muted-foreground">{value} of {max}</span></div>
    <div role="progressbar" aria-label="Avatar setup progress" aria-valuemin={0} aria-valuemax={max} aria-valuenow={value} className="h-1.5 overflow-hidden rounded-full bg-hover-strong">
      <div className="h-full rounded-full bg-primary transition-[width] duration-300 motion-reduce:transition-none" style={{ width: `${(value / max) * 100}%` }} />
    </div>
  </div>;
}

function SetupDetails({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return <div className="grid min-w-0 gap-2 border-t border-border pt-2">
    <Button variant="ghost-muted" size="sm" className="-mx-2 justify-start self-start" aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>
      <ChevronRight aria-hidden="true" className={cn("transition-transform motion-reduce:transition-none", open && "rotate-90")} />Details
    </Button>
    {open ? <div id={id} role="region" aria-label="Setup details" tabIndex={0} className="grid max-h-[min(18rem,40dvh)] min-w-0 gap-3 overflow-y-auto overscroll-contain outline-none">{children}</div> : null}
  </div>;
}
