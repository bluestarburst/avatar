import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { BACKGROUND_INTERVAL_MINUTES, DEFAULT_AGENT_ID, type AvatarReplyLength, type ProfileBackgroundPolicy } from "@assistant/core/conversation";
import { Chip } from "@heroui/react/chip";
import { friendlyModelName } from "./localModels.js";
import { ChevronLeft, ChevronRight, Plus, RefreshCw, Trash2 } from "lucide-react";
import { Button, Input, Textarea } from "../components.js";
import { SelectControl } from "../select.js";
import { SettingsFooter, SettingsRow, SettingsSection, ToggleField } from "../settings.js";
import {
  DEFAULT_PROFILE_TEMPLATES,
  ProfileConflictError,
  type ProfileChanges,
  type ProfileDetail,
  type ProfilesPanelProps,
  type ProfileSummary,
} from "./types.js";

type View = { kind: "list" } | { kind: "create" } | { kind: "edit"; id: string };

const REPLY_LENGTHS = [
  { value: "sentences-1-2", label: "1–2 sentences" },
  { value: "sentences-3-4", label: "3–4 sentences" },
  { value: "paragraph", label: "A short paragraph" },
  { value: "detailed", label: "Detailed" },
] as const satisfies readonly { value: AvatarReplyLength; label: string }[];

const COMPUTER_LIMIT = "computer";
const VRAM_CAPS_GB = [4, 8, 12, 16, 24, 32] as const;

function vramCapOptions(current: number | null) {
  const caps: number[] = [...VRAM_CAPS_GB];
  if (current !== null && !caps.includes(current)) caps.push(current);
  return [
    { id: COMPUTER_LIMIT, label: "Use computer limit" },
    ...caps.sort((left, right) => left - right).map(gb => ({ id: String(gb), label: `${gb} GB` })),
  ];
}

const IDLE_CHOICES = [60, 300, 600, 900, 1800, 3600] as const;
const INTERVAL_CHOICES = [30, 60, 120, 180, 360, 720, 1440] as const;
const minutes = (value: number) => value < 60 ? `${value} min` : value % 60 === 0 ? `${value / 60} h` : `${(value / 60).toFixed(1)} h`;
const choices = (values: readonly number[], current: number, label: (value: number) => string) =>
  [...new Set([...values, current])].sort((a, b) => a - b).map(value => ({ id: String(value), label: label(value) }));

const BACKGROUND_PURPOSE_TEXT: Record<ProfileBackgroundPolicy["purpose"], string> = {
  curiosity: "Explores topics on its own while you are away and shares what is worth telling you.",
  personality: "Reads finished conversations and suggests the companion's mood, style, gestures and memories for you to review.",
};

/** When and where a background profile runs. Its one computer is also its only spawn device. */
function BackgroundControls({ hosts, policy, disabled, onChange }: {
  hosts: readonly ProfilesPanelProps["hosts"][number][];
  policy: ProfileBackgroundPolicy;
  disabled: boolean;
  onChange(policy: ProfileBackgroundPolicy): void;
}) {
  const owner = hosts.some(host => host.id === policy.ownerDeviceId) ? hosts : [
    ...hosts, { id: policy.ownerDeviceId, name: "Unknown computer", online: false },
  ];
  return <>
    <SettingsRow title="Background work" description={BACKGROUND_PURPOSE_TEXT[policy.purpose]} />
    <ToggleField label="Run in the background" selected={policy.enabled} disabled={disabled}
      description="Runs only after you and every other profile have been idle for a while. Anything you do stops it."
      onChange={enabled => onChange({ ...policy, enabled })} />
    <SettingsRow title="Runs on" description="One computer runs it, so there is one set of notes."
      control={<SelectControl label="Runs on" value={policy.ownerDeviceId} disabled={disabled}
        options={owner.map(host => ({ id: host.id, label: host.online ? host.name : `${host.name} (offline)` }))}
        onChange={ownerDeviceId => onChange({ ...policy, ownerDeviceId })} />} />
    <SettingsRow title="Wait until idle for"
      control={<SelectControl label="Wait until idle for" value={String(policy.idleSeconds)} disabled={disabled}
        options={choices(IDLE_CHOICES, policy.idleSeconds, seconds => minutes(Math.round(seconds / 60)))}
        onChange={value => onChange({ ...policy, idleSeconds: Number(value) })} />} />
    <SettingsRow title="Try every"
      control={<SelectControl label="Try every" value={String(policy.intervalMinutes)} disabled={disabled}
        options={choices(INTERVAL_CHOICES.filter(value => value >= BACKGROUND_INTERVAL_MINUTES.min), policy.intervalMinutes, minutes)}
        onChange={value => onChange({ ...policy, intervalMinutes: Number(value) })} />} />
  </>;
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const CONFLICT_NOTICE = "This profile was changed on another device. The latest version is loaded; review it and try again.";

/** Agents: a list, one edit view and one create view. Every agent is a template on every device. */
export function ProfilesPanel(props: ProfilesPanelProps) {
  const { profiles, status = "ready" } = props;
  const [view, setView] = useState<View>({ kind: "list" });
  const [notice, setNotice] = useState("");
  const editing = view.kind === "edit" ? profiles.find(profile => profile.id === view.id) : undefined;

  // An agent removed elsewhere while its edit view is open returns to the list.
  useEffect(() => {
    if (view.kind === "edit" && status === "ready" && !editing) {
      setView({ kind: "list" });
      setNotice("That profile is no longer available.");
    }
  }, [view, status, editing]);

  if (view.kind === "create") {
    return <CreateProfile {...props} onBack={() => setView({ kind: "list" })}
      onCreated={() => { setNotice("Profile created."); setView({ kind: "list" }); }} />;
  }
  if (view.kind === "edit" && editing) {
    return <EditProfile key={editing.id} {...props} profile={editing} onBack={() => setView({ kind: "list" })}
      onDeleted={() => { setNotice(`Deleted ${editing.displayName}.`); setView({ kind: "list" }); }} />;
  }
  return <ProfileList {...props} notice={notice}
    onOpen={profile => { setNotice(""); setView({ kind: "edit", id: profile.id }); }}
    onCreate={() => { setNotice(""); setView({ kind: "create" }); }} />;
}

function modelLabel(profile: ProfileSummary): string {
  if (profile.configName) return profile.configName;
  if (profile.selectedModel) return profile.selectedModel.includes("/") && !profile.selectedModel.startsWith("hf.co/")
    ? profile.selectedModel : friendlyModelName(profile.selectedModel);
  return profile.availableModels?.length ? "No model chosen" : "No model selection";
}

function ProfileList({ profiles, status = "ready", error, onRefresh, notice, onOpen, onCreate }: ProfilesPanelProps & {
  notice: string; onOpen(profile: ProfileSummary): void; onCreate(): void;
}) {
  return <SettingsSection title="Profiles" aria-label="Profiles"
    description="Templates for the main Avatar chat and worker agents. Stored on every device and run on their allowed computers."
    headerAction={<>
      <Button type="button" size="sm" variant="outline" onClick={onCreate}><Plus className="size-4" aria-hidden="true" />New profile</Button>
      {onRefresh ? <Button type="button" size="sm" variant="ghost" onClick={onRefresh} disabled={status === "loading"}><RefreshCw className="size-4" aria-hidden="true" />Refresh</Button> : null}
    </>}>
    {notice ? <p role="status" className="text-xs text-muted-foreground">{notice}</p> : null}
    {status === "loading" && !profiles.length ? <p role="status" className="text-xs text-muted-foreground">Loading profiles…</p> : null}
    {status === "error" ? <p role="alert" className="whitespace-pre-line text-xs text-destructive [overflow-wrap:anywhere]">{error || "Profiles could not be loaded."}</p> : null}
    {status === "ready" && !profiles.length ? <p className="text-xs text-muted-foreground">No profiles yet. Create one to get started.</p> : null}
    {profiles.length ? <ul data-flush className="m-0 list-none divide-y divide-border" aria-label="Profiles">
      {profiles.map(profile => <li key={profile.id}>
        <button type="button" className="flex min-h-14 w-full cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left text-foreground transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          aria-label={`${profile.displayName}, ${profile.hostName}, ${modelLabel(profile)}`}
          onClick={() => onOpen(profile)}>
          <span className="grid min-w-0 flex-1 gap-0.5">
            <span className="flex min-w-0 items-center gap-2">
              <strong className="block min-w-0 truncate text-sm font-medium leading-5 text-foreground">{profile.displayName}</strong>
              {profile.protected ? <Chip size="sm" variant="soft" className="shrink-0">Conversation</Chip> : null}
              {profile.background ? <Chip size="sm" variant="soft" className="shrink-0">Background</Chip> : null}
            </span>
            <span className="block truncate text-xs text-muted-foreground" title={modelLabel(profile)}>
              {profile.hostName} · {modelLabel(profile)}
            </span>
          </span>
          <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>
      </li>)}
    </ul> : null}
  </SettingsSection>;
}

function BackButton({ onBack }: { onBack(): void }) {
  return <Button type="button" variant="ghost" size="sm" onClick={onBack} aria-label="Back to profiles">
    <ChevronLeft className="size-4" aria-hidden="true" />Profiles
  </Button>;
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function SpawnDevices({ hosts, selected, configId, maySpawn, disabled, onChange }: {
  hosts: readonly ProfilesPanelProps["hosts"][number][];
  selected: readonly string[];
  configId: string;
  maySpawn?: ProfilesPanelProps["maySpawn"];
  disabled: boolean;
  onChange(ids: string[]): void;
}) {
  // One switch row per computer, so the choice reads like every other setting.
  return <>
    <SettingsRow title="Runs on" description={selected.length ? "New messages run on the first selected computer." : "New messages can run on any computer."} />
    {hosts.length ? hosts.map(host => {
      const allowed = maySpawn?.(host.id, configId) !== false;
      const checked = selected.includes(host.id);
      return <ToggleField key={host.id} label={host.name} selected={checked} disabled={disabled || (!allowed && !checked)}
        description={[host.online ? "Online" : "Offline", allowed ? "" : "Model does not fit"].filter(Boolean).join(" · ")}
        onChange={next => onChange(next ? [...selected, host.id] : selected.filter(id => id !== host.id))} />;
    }) : <SettingsRow title="No computers are enrolled." />}
  </>;
}

function EditProfile({ profile, hosts, configs, maySpawn, loadProfile, saveProfile, deleteProfile, onBack, onDeleted }: ProfilesPanelProps & {
  profile: ProfileSummary; onBack(): void; onDeleted(): void;
}) {
  const [detail, setDetail] = useState<ProfileDetail>();
  const [loadError, setLoadError] = useState("");
  const [form, setForm] = useState({
    displayName: "", description: "", instructions: "", spawnDeviceIds: [] as string[], modelConfigId: "default",
    showThinking: false, avatarReplyLength: REPLY_LENGTHS[0].value as AvatarReplyLength,
    maxVramGb: null as number | null,
    background: undefined as ProfileBackgroundPolicy | undefined,
  });
  const isAvatar = profile.id === DEFAULT_AGENT_ID;
  const replyLengthIndex = REPLY_LENGTHS.findIndex(step => step.value === form.avatarReplyLength);
  const replyLength = REPLY_LENGTHS[replyLengthIndex].label;
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [saved, setSaved] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const fieldId = useId();
  const mounted = useRef(true);
  const loadRef = useRef(loadProfile);
  loadRef.current = loadProfile;
  const apply = useCallback((next: ProfileDetail) => {
    setDetail(next);
    setForm({
      displayName: next.displayName, description: next.description, instructions: next.instructions,
      spawnDeviceIds: [...(next.spawnDeviceIds ?? [])],
      modelConfigId: next.modelConfigId || "default",
      showThinking: next.showThinking ?? false,
      avatarReplyLength: next.avatarReplyLength ?? REPLY_LENGTHS[0].value,
      maxVramGb: next.maxVramGb ?? null,
      background: next.background ? { ...next.background } : undefined,
    });
  }, []);
  const load = useCallback(async () => {
    setLoadError("");
    try {
      const next = await loadRef.current(profile);
      if (mounted.current) apply(next);
      return true;
    } catch (error) {
      if (mounted.current) setLoadError(errorText(error));
      return false;
    }
  }, [profile, apply]);
  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; };
    // Reload only when the profile changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile.id]);

  const hostChanged = detail !== undefined && !sameIds(form.spawnDeviceIds, detail.spawnDeviceIds ?? []);
  const changes: ProfileChanges = {};
  if (detail) {
    if (hostChanged) changes.spawnDeviceIds = form.spawnDeviceIds;
    if (form.displayName.trim() !== detail.displayName) changes.displayName = form.displayName.trim();
    if (form.description !== detail.description) changes.description = form.description;
    if (form.instructions !== detail.instructions) changes.instructions = form.instructions;
    if (form.modelConfigId !== (detail.modelConfigId || "default")) changes.modelConfigId = form.modelConfigId;
    if (form.showThinking !== (detail.showThinking ?? false)) changes.showThinking = form.showThinking;
    if (form.maxVramGb !== (detail.maxVramGb ?? null)) changes.maxVramGb = form.maxVramGb;
    if (form.background && JSON.stringify(form.background) !== JSON.stringify(detail.background)) {
      changes.background = form.background;
      changes.spawnDeviceIds = [form.background.ownerDeviceId];
    }
    if (isAvatar && form.avatarReplyLength !== (detail.avatarReplyLength ?? REPLY_LENGTHS[0].value)) {
      changes.avatarReplyLength = form.avatarReplyLength;
    }
  }
  const dirty = Object.keys(changes).length > 0;
  const fieldsLocked = saving || !detail;
  const nameInvalid = Boolean(detail) && !form.displayName.trim();

  async function recover(): Promise<void> {
    setConflict(true);
    setConfirmDelete(false);
    await load();
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!detail || !dirty || nameInvalid) return;
    setSaving(true); setSaveError(""); setSaved(false); setConflict(false);
    try {
      const next = await saveProfile(profile, changes, detail.revision);
      if (!mounted.current) return;
      apply(next); setSaved(true);
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof ProfileConflictError) await recover();
      else setSaveError(errorText(error));
    } finally {
      if (mounted.current) setSaving(false);
    }
  }
  async function remove() {
    if (!detail) return;
    setDeleting(true); setSaveError("");
    try {
      await deleteProfile(profile, detail.revision);
      if (mounted.current) onDeleted();
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof ProfileConflictError) await recover();
      else { setSaveError(errorText(error)); setConfirmDelete(false); }
    } finally {
      if (mounted.current) setDeleting(false);
    }
  }

  return <SettingsSection title={profile.displayName} aria-label={`Edit ${profile.displayName}`}
    description={`Runs on ${profile.hostName}`}
    headerAction={<BackButton onBack={onBack} />}>
    {loadError ? <div className="grid justify-items-start gap-2">
      <p role="alert" className="whitespace-pre-line text-xs text-destructive [overflow-wrap:anywhere]">{loadError}</p>
      <Button type="button" size="sm" variant="outline" onClick={() => void load()}>Try again</Button>
    </div> : null}
    {!detail && !loadError ? <p role="status" className="text-xs text-muted-foreground">Loading profile…</p> : null}
    {conflict ? <p role="alert" className="text-xs text-muted-foreground">{CONFLICT_NOTICE}</p> : null}
    {detail?.note ? <p className="text-xs text-muted-foreground">{detail.note}</p> : null}
    {profile.protected ? <p className="text-xs text-muted-foreground">This built-in profile configures the main Avatar chat and cannot be deleted.</p> : null}
    <form data-flush className="divide-y divide-border [&>*:not([data-flush])]:px-4 [&>*:not([data-flush])]:py-3" onSubmit={save} aria-label="Profile details">
      <SettingsRow title="Name" htmlFor={`${fieldId}-name`}
        control={<Input id={`${fieldId}-name`} value={detail ? form.displayName : profile.displayName} maxLength={128} required disabled={fieldsLocked}
          onChange={event => { setForm({ ...form, displayName: event.target.value }); setSaved(false); }} />} />
      <SettingsRow title="Description" htmlFor={`${fieldId}-description-field`}>
        <Textarea id={`${fieldId}-description-field`} value={detail ? form.description : profile.description ?? ""} rows={2} maxLength={2000} disabled={fieldsLocked}
          onChange={event => { setForm({ ...form, description: event.target.value }); setSaved(false); }} />
      </SettingsRow>
      <SettingsRow title="Instructions" htmlFor={`${fieldId}-instructions`}>
        <Textarea id={`${fieldId}-instructions`} value={form.instructions} rows={6} disabled={fieldsLocked}
          onChange={event => { setForm({ ...form, instructions: event.target.value }); setSaved(false); }} />
      </SettingsRow>
      <ToggleField label="Show thinking" selected={form.showThinking} disabled={fieldsLocked}
        description="Show reasoning in chat when the model supports thinking."
        onChange={showThinking => { setForm({ ...form, showThinking }); setSaved(false); }} />
      {isAvatar ? <SettingsRow title="Preferred reply length" htmlFor={`${fieldId}-reply-length`}
        description="You can always ask Avatar for more detail."
        control={<div className="grid gap-1">
          <input id={`${fieldId}-reply-length`} type="range" min={0} max={REPLY_LENGTHS.length - 1} step={1}
            value={replyLengthIndex} aria-valuetext={replyLength} disabled={fieldsLocked}
            onChange={event => {
              setForm({ ...form, avatarReplyLength: REPLY_LENGTHS[event.currentTarget.valueAsNumber].value });
              setSaved(false);
            }} />
          <output htmlFor={`${fieldId}-reply-length`} className="text-xs text-muted-foreground">{replyLength}</output>
        </div>} /> : null}
      {form.background ? <BackgroundControls hosts={hosts} policy={form.background} disabled={fieldsLocked}
        onChange={background => { setForm({ ...form, background, spawnDeviceIds: [background.ownerDeviceId] }); setSaved(false); }} />
        : <SpawnDevices hosts={hosts} selected={form.spawnDeviceIds} configId={form.modelConfigId} maySpawn={maySpawn} disabled={fieldsLocked}
          onChange={spawnDeviceIds => { setForm({ ...form, spawnDeviceIds }); setSaved(false); }} />}
      {configs?.length ? <SettingsRow title="Model config"
        control={<SelectControl label="Model config" value={form.modelConfigId} disabled={fieldsLocked}
          options={configs.map(config => ({ id: config.id, label: config.name }))}
          onChange={modelConfigId => { setForm({ ...form, modelConfigId }); setSaved(false); }} />} />
        : <p className="text-xs text-muted-foreground">Uses the Default model config.</p>}
      <SettingsRow title="Max GPU memory"
        description="Cap GPU memory for this profile’s local model. Models larger than this cap offload extra layers to system RAM (slower than a smaller model that fits in VRAM)."
        control={<SelectControl label="Max GPU memory" disabled={fieldsLocked}
          value={form.maxVramGb === null ? COMPUTER_LIMIT : String(form.maxVramGb)}
          options={vramCapOptions(form.maxVramGb)}
          onChange={value => { setForm({ ...form, maxVramGb: value === COMPUTER_LIMIT ? null : Number(value) }); setSaved(false); }} />} />
      <SettingsFooter status={<>
        {saveError ? <p role="alert" className="whitespace-pre-line text-destructive [overflow-wrap:anywhere]">{saveError}</p> : null}
        {saved && !dirty ? <p role="status">Saved.</p> : null}
      </>}>
        <Button type="submit" size="sm" disabled={saving || !detail || !dirty || nameInvalid}>{saving ? "Saving…" : "Save changes"}</Button>
      </SettingsFooter>
    </form>
    {!profile.protected ? confirmDelete ? <div role="group" aria-label="Confirm delete" className="grid gap-3">
      <p className="text-sm text-foreground">Delete {profile.displayName} on every device? Its template and settings are removed from each computer. This can’t be undone.</p>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmDelete(false)} disabled={deleting}>Cancel</Button>
        <Button type="button" size="sm" variant="destructive" onClick={() => void remove()} disabled={deleting}>{deleting ? "Deleting…" : "Delete"}</Button>
      </div>
    </div> : <div className="flex flex-wrap items-center gap-2">
      <Button type="button" size="sm" variant="ghost" className="text-destructive" disabled={!detail || saving} onClick={() => setConfirmDelete(true)}>
        <Trash2 className="size-4" aria-hidden="true" />Delete profile
      </Button>
    </div> : null}
  </SettingsSection>;
}

function CreateProfile({ hosts, configs, maySpawn, templates = DEFAULT_PROFILE_TEMPLATES, createProfile, onBack, onCreated }: ProfilesPanelProps & {
  onBack(): void; onCreated(): void;
}) {
  const [hostIds, setHostIds] = useState<string[]>([]);
  const [configId, setConfigId] = useState(configs?.some(config => config.id === "performance") ? "performance" : configs?.[0]?.id ?? "performance");
  const [template, setTemplate] = useState(templates[0]?.id ?? "general");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const nameId = useId();
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const canCreate = Boolean(name.trim()) && !busy;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!canCreate) return;
    setBusy(true); setError("");
    try {
      await createProfile({ hostIds, displayName: name.trim(), template, configId });
      if (mounted.current) onCreated();
    } catch (nextError) {
      if (mounted.current) setError(errorText(nextError));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  return <SettingsSection title="New profile" aria-label="New profile" description="Choose where it runs and what to start from."
    headerAction={<BackButton onBack={onBack} />}>
    <form data-flush className="divide-y divide-border [&>*:not([data-flush])]:px-4 [&>*:not([data-flush])]:py-3" onSubmit={submit} aria-label="New profile details">
      <SpawnDevices hosts={hosts} selected={hostIds} configId={configId} maySpawn={maySpawn} disabled={busy} onChange={setHostIds} />
      {configs?.length ? <SettingsRow title="Model config"
        control={<SelectControl label="Model config" value={configId} disabled={busy}
          options={configs.map(config => ({ id: config.id, label: config.name }))} onChange={setConfigId} />} /> : null}
      <SettingsRow title="Starting template"
        control={<SelectControl label="Starting template" value={template} onChange={setTemplate} disabled={busy}
          options={templates.map(item => ({ id: item.id, label: item.label, description: item.description }))} />} />
      <SettingsRow title="Name" htmlFor={nameId}
        control={<Input id={nameId} value={name} onChange={event => setName(event.target.value)} maxLength={128} required disabled={busy} placeholder="Research assistant" />} />
      <SettingsFooter status={error ? <p role="alert" className="whitespace-pre-line text-destructive [overflow-wrap:anywhere]">{error}</p> : null}>
        <Button type="submit" size="sm" disabled={!canCreate}>{busy ? "Creating…" : "Create profile"}</Button>
      </SettingsFooter>
    </form>
  </SettingsSection>;
}
