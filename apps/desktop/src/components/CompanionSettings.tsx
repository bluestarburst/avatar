import { useEffect, useRef, useState } from "react";
import { Button, CheckboxField, Field, Input, SettingsFooter, SettingsRow, SettingsSection, Textarea } from "../design/index.js";
import type { CompanionConfiguration, CompanionStatus, HarnessAdapter } from "@assistant/adapters/browser";

import { LiveModelPicker } from "@assistant/beautiful-ui/primitives/PromptBar";
import { desktopModelCatalog, type UiModelOption } from "../uiState.js";
import { prepareLocalModel } from "../prepareLocalModel.js";
import { loadOllamaModel, subscribeOllamaProgress } from "../tauriBridge.js";

const initial: CompanionConfiguration = { version: 1, enabled: false, managerMode: false, companionModel: "qwen3.5:0.8b", workerModel: "qwen3.5:0.8b", checkIns: { enabled: false } };

/** The feature flag is runtime configuration; closing Settings never changes it. */
export function CompanionSettings({ harness, accountDisplayName, onStatus, models, systemMemoryGb }: { models?: readonly UiModelOption[]; systemMemoryGb?: number; harness: HarnessAdapter; accountDisplayName?: string | null; onStatus?: (status: CompanionStatus) => void }) {
  const [configuration, setConfiguration] = useState(initial);
  const [managedModels, setManagedModels] = useState(false);
  const [status, setStatus] = useState<CompanionStatus>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [installedModels, setInstalledModels] = useState<string[]>([]);
  const pendingModel = useRef<string | null>(null);
  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | undefined;
    void subscribeOllamaProgress(event => {
      if (!active || event.model !== pendingModel.current) return;
      const percent = event.total && event.completed != null ? ` ${Math.round(event.completed / event.total * 100)}%` : "";
      setMessage(`${event.model}: ${event.status}${percent}`);
    }).then(value => { if (active) unsubscribe = value; else value(); });
    return () => { active = false; unsubscribe?.(); };
  }, []);
  const options = (models ?? desktopModelCatalog.map(model => ({ ...model, recommended: false, available: false }))).map(model => ({
    ...model,
    available: model.available || installedModels.includes(model.id),
    label: model.label + (systemMemoryGb !== undefined && model.minimumMemoryGb > systemMemoryGb ? ` — needs ${model.minimumMemoryGb}+ GB` : ""),
    disabled: (systemMemoryGb !== undefined && model.minimumMemoryGb > systemMemoryGb),
  }));
  useEffect(() => {
    let active = true;
    void harness.manageModels?.({ operation: "status" }).then(value => { if (active) setManagedModels(value.capability?.management === true); }).catch(() => { if (active) setManagedModels(false); });
    void harness.companionStatus?.().then(value => {
      if (!active) return;
      setStatus(value); onStatus?.(value);
      if (typeof value.enabled === "boolean") setConfiguration({
        version: 1, enabled: value.enabled,
        managerMode: value.managerMode ?? false,
        companionModel: value.companionModel ?? initial.companionModel,
        workerModel: value.workerModel ?? initial.workerModel,
        relationshipSummary: value.relationshipSummary ?? (accountDisplayName?.trim()
          ? `Account display name: ${JSON.stringify(accountDisplayName.trim().slice(0, 128))}.` : ""),
        checkIns: value.checkIns ?? initial.checkIns,
      });
    }).catch(() => { if (active) setMessage("Companion settings are unavailable on this host."); });
    return () => { active = false; };
  }, [harness, accountDisplayName]);
  async function save(enabled = configuration.enabled) {
    setBusy(true); setMessage("");
    try {
      const value = await harness.configureCompanion?.({ ...configuration, enabled });
      if (value?.status !== "ok") throw new Error(value?.status === "busy" ? "Finish or cancel active conversations and tasks before changing roles." : value?.status === "unavailable" ? "Role settings are unavailable. Check the installed models and check-in timezone." : "This Hermes version does not support the companion integration.");
      const confirmed = await harness.companionStatus?.() ?? value;
      setConfiguration(current => ({ ...current, enabled })); setStatus(confirmed); onStatus?.(confirmed);
      setMessage(enabled ? "Saved. Your next Avatar message uses the companion session." : "Disabled. Both profiles and their history are preserved.");
    } catch (error) { setMessage(error instanceof Error ? error.message : "The settings could not be saved."); }
    finally { setBusy(false); }
  }
  async function selectModel(role: "companionModel" | "workerModel", model: string) {
    if (busy || pendingModel.current) return;
    if (!harness.configureCompanion || !status || status.capability?.profileMessaging !== true) {
      setMessage("This Hermes version does not support companion model settings."); return;
    }
    pendingModel.current = model; setBusy(true); setMessage("");
    try {
      const ready = await prepareLocalModel(model, setMessage);
      setInstalledModels(ready.models);
      await loadOllamaModel(model);
      setMessage(`Setting up ${role === "companionModel" ? "the companion" : "the worker"} with ${model}…`);
      // Model selection commits this role only, preserving the other role and
      // the saved flag/check-in settings rather than unrelated unsaved edits.
      const requested: CompanionConfiguration = { version: 1, enabled: status.enabled ?? false,
        managerMode: status.managerMode ?? configuration.managerMode ?? false,
        companionModel: status.companionModel ?? initial.companionModel,
        workerModel: status.workerModel ?? initial.workerModel,
        relationshipSummary: status.relationshipSummary ?? configuration.relationshipSummary,
        checkIns: status.checkIns ?? initial.checkIns, [role]: model };
      const value = await harness.configureCompanion(requested);
      if (value.status !== "ok") throw new Error(value.status === "busy"
        ? "Model downloaded. Finish or cancel active conversations and tasks, then select it again to apply."
        : "Model downloaded, but Hermes could not apply it. The previous model remains selected.");
      const confirmed = await harness.companionStatus?.() ?? value;
      if (confirmed[role] !== model) throw new Error("Hermes did not confirm the selected model. Try again.");
      setStatus(confirmed); onStatus?.(confirmed);
      setConfiguration(current => ({ ...current, [role]: model }));
      setMessage(`${role === "companionModel" ? "Companion" : "Worker"} ${confirmed.enabled ? "now uses" : "will use"} ${model}${confirmed.enabled ? "." : " when enabled."}`);
    } catch (error) { setMessage(error instanceof Error ? error.message : "Model setup failed. Try again."); }
    finally { pendingModel.current = null; setBusy(false); }
  }
  return <SettingsSection title="Companion" aria-label="Companion settings"
    description="The companion chats with you while Hermes handles substantive work. Experimental, on this desktop."
    headerAction={<span className="text-xs text-muted-foreground" role="status">{status ? configuration.enabled ? "Enabled" : "Disabled" : "Checking compatibility…"}</span>}>
    <div><CheckboxField label="The companion manages requests with separate background task sessions" checked={configuration.managerMode ?? false} disabled={busy || !status} onChange={event => setConfiguration({ ...configuration, managerMode: event.target.checked })} /></div>
    {!managedModels ? <>
      <SettingsRow title="Companion model" description="For conversation. Selecting a model downloads and sets it up automatically."
        control={<div className="w-60 min-w-0"><LiveModelPicker variant="field" ariaLabel="Companion model" models={options} selectedModel={configuration.companionModel} disabled={busy || !status} onSelect={model => void selectModel("companionModel", model)} /></div>} />
      <SettingsRow title="Worker model" description="For tools, research, and coding. Models are installed before switching."
        control={<div className="w-60 min-w-0"><LiveModelPicker variant="field" ariaLabel="Worker model" models={options} selectedModel={configuration.workerModel} disabled={busy || !status} onSelect={model => void selectModel("workerModel", model)} /></div>} />
    </> : <SettingsRow title="Models" description="Choose conversation and worker models in Profiles & models." />}
    <Field label="Confirmed relationship summary" description="Facts and preferences you want the companion to remember. Seeds the new profile once; later memory stays with Hermes.">
      <Textarea rows={3} maxLength={4096} disabled={busy} value={configuration.relationshipSummary ?? ""} onChange={event => setConfiguration({ ...configuration, relationshipSummary: event.target.value })} />
    </Field>
    <div className="grid gap-3">
      <CheckboxField label="Occasional check-ins" disabled={busy} checked={configuration.checkIns.enabled} onChange={event => setConfiguration({ ...configuration, checkIns: { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, startHour: 9, endHour: 21, ...configuration.checkIns, enabled: event.target.checked } })} />
      {configuration.checkIns.enabled ? <>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]">
          <Field label="Timezone"><Input disabled={busy} value={configuration.checkIns.timezone ?? ""} placeholder="America/Chicago" onChange={event => setConfiguration({ ...configuration, checkIns: { ...configuration.checkIns, timezone: event.target.value } })} /></Field>
          <Field label="Start hour"><Input type="number" min={0} max={23} disabled={busy} value={configuration.checkIns.startHour ?? 9} onChange={event => setConfiguration({ ...configuration, checkIns: { ...configuration.checkIns, startHour: Number(event.target.value) } })} /></Field>
          <Field label="End hour"><Input type="number" min={1} max={23} disabled={busy} value={configuration.checkIns.endHour ?? 21} onChange={event => setConfiguration({ ...configuration, checkIns: { ...configuration.checkIns, endHour: Number(event.target.value) } })} /></Field>
        </div>
        <p className="text-xs text-muted-foreground">Considered every 30 minutes during active hours. Silence is allowed; at most two casual messages daily. Missed check-ins are skipped.</p>
      </> : null}
    </div>
    <SettingsFooter status={message ? <span role="status" aria-live="polite" className="text-foreground">{message}</span> : null}>
      {configuration.enabled ? <Button variant="outline" disabled={busy} onClick={() => void save(false)}>Disable companion</Button> : null}
      <Button disabled={busy || status?.capability?.profileMessaging !== true} onClick={() => void save(true)}>{busy ? "Saving…" : configuration.enabled ? "Save settings" : "Enable experimental companion"}</Button>
    </SettingsFooter>
  </SettingsSection>;
}
