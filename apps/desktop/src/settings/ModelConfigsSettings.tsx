import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2, X } from "lucide-react";
import { DEFAULT_DYNAMIC_FLOORS, defaultModelConfig, type DynamicFloors, type ModelConfig, type ModelConfigEntry, type NativeReplicationStore } from "@assistant/core/conversation";
import { buildModelPickerList, modelPickerKey, type ModelPickerCandidate } from "@assistant/core/harness-fleet";
import { friendlyModelName, presentLocalModels } from "@assistant/ui";
import { Badge, Button, Input, SelectControl, SettingsFooter, SettingsRow, SettingsSection, StatusText, ToggleField } from "../design/index.js";
import { ModelPickerPopover } from "../components/model-picker/ModelPicker.js";
import type { DeviceView } from "./deviceSettingsSnapshot.js";
import { autoLocalModel, refuseMemoryOverflow } from "./deviceMemoryPlan.js";
import { DEFAULT_PROFILE_TEMPLATES } from "./defaultProfileTemplates.js";

type Row = Awaited<ReturnType<NativeReplicationStore["modelConfigs"]>>[number];
type Option = { candidate: ModelPickerCandidate; entry: ModelConfigEntry };

const errorText = (failure: unknown) => failure instanceof Error ? failure.message : String(failure);
const entryKey = (entry: ModelConfigEntry) => entry.kind === "cloud" ? `cloud:${entry.provider}:${entry.model}` : `local:${entry.deviceId}:${entry.engine}:${entry.model}`;

/** The next unused id and a name that is not already on screen. */
function nextConfigIdentity(existing: readonly { configId: string; name: string }[]): { configId: string; name: string } {
  const ids = new Set(existing.map(config => config.configId));
  const names = new Set(existing.map(config => config.name));
  let index = existing.length + 1;
  while (ids.has(`config-${index}`)) index += 1;
  const configId = ids.has("performance") ? `config-${index}` : "performance";
  const base = configId === "performance" ? "Performance" : "New config";
  let name = base;
  let suffix = 2;
  while (names.has(name)) {
    name = `${base} ${suffix}`;
    suffix += 1;
  }
  return { configId, name };
}

const WHEN_SHORT_OPTIONS = [
  { id: "skip", label: "Skip if short" },
  { id: "slow", label: "Run slower" },
] as const;

function withoutWhenShort(entry: Extract<ModelConfigEntry, { kind: "local" }>): ModelConfigEntry {
  const { whenShort: _whenShort, ...rest } = entry;
  return rest;
}

function withoutDynamic(config: ModelConfig): ModelConfig {
  const { dynamic: _dynamic, ...rest } = config;
  return rest;
}

const FLOOR_FIELDS = [
  { key: "firstTokenMs", title: "Longest first-token wait", unit: "s", toView: (value: number) => value / 1000, fromView: (value: number) => Math.round(value * 1000), min: 0.1, max: 600, step: 0.1 },
  { key: "minContextTokens", title: "Smallest context window", unit: "K tokens", toView: (value: number) => value / 1024, fromView: (value: number) => Math.round(value) * 1024, min: 4, max: 16384, step: 1 },
  { key: "minTokensPerSecond", title: "Slowest reply speed", unit: "tokens/s", toView: (value: number) => value, fromView: (value: number) => value, min: 0, max: 10000, step: 1 },
] as const satisfies readonly { key: keyof DynamicFloors; [field: string]: unknown }[];

function FloorsEditor({ configId, floors, onChange }: { configId: string; floors: DynamicFloors; onChange(floors: DynamicFloors): void }) {
  return <>{FLOOR_FIELDS.map(field => {
    const id = `floor-${configId}-${field.key}`;
    return <SettingsRow key={field.key} title={field.title} htmlFor={id}
      description={field.key === "minContextTokens" ? "Measured on each computer. A model below a floor is used only when nothing better fits." : undefined}
      control={<span className="inline-flex items-center gap-2">
        <Input id={id} type="number" className="w-24" min={field.min} max={field.max} step={field.step} value={field.toView(floors[field.key])}
          onChange={event => {
            const value = Number(event.target.value);
            if (Number.isFinite(value) && value >= field.min && value <= field.max) onChange({ ...floors, [field.key]: field.fromView(value) });
          }} />
        <span className="text-xs text-muted-foreground">{field.unit}</span>
      </span>} />;
  })}</>;
}

/** Picker options: connected cloud providers, then each device's local engines and their installed models. */
export function modelConfigOptions(input: {
  clouds: readonly ModelPickerCandidate[];
  views: ReadonlyMap<string, DeviceView>;
  deviceName(deviceId: string): string;
}): Option[] {
  const options: Option[] = input.clouds.filter(item => item.kind === "cloud").map(candidate => ({
    candidate, entry: { kind: "cloud", provider: candidate.reference.connectionId, model: candidate.reference.model },
  }));
  for (const [deviceId, view] of input.views) {
    for (const engine of view.engines) {
      for (const { id: model, label } of presentLocalModels(engine.models)) {
        options.push({
          entry: { kind: "local", deviceId, engine: engine.kind, model },
          candidate: {
            reference: { version: 1, provider: engine.kind, model, connectionId: `${deviceId}:${engine.kind}` },
            label, connectionName: `${input.deviceName(deviceId)} · ${engine.name}`,
            kind: "local", available: true,
          },
        });
      }
    }
  }
  return options;
}

/** Account-wide model configs. The same list is on every signed-in device. */
export function ModelConfigsSettings({ replica, subscribeReplica, replicaChanged, cloudModels, deviceName, deviceViews, prepareDevices, inventoryKey }: {
  replica: NativeReplicationStore;
  subscribeReplica(listener: () => void): () => void;
  replicaChanged(): Promise<void>;
  /** Models of the cloud providers connected in Hermes. */
  cloudModels(): Promise<ModelPickerCandidate[]>;
  deviceName(deviceId: string): string;
  deviceViews: () => ReadonlyMap<string, DeviceView>;
  prepareDevices?: (onDeviceRead?: (deviceId: string, view: DeviceView) => void) => Promise<ReadonlyMap<string, DeviceView>>;
  inventoryKey?: string;
}) {
  const [rows, setRows] = useState<Row[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [pendingConfigs, setPendingConfigs] = useState<ModelConfig[]>([]);
  const [selected, setSelected] = useState("default");
  const [focusId, setFocusId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const pendingRef = useRef<ModelConfig[]>([]);
  const [clouds, setClouds] = useState<ModelPickerCandidate[]>([]);
  const [views, setViews] = useState<ReadonlyMap<string, DeviceView>>(() => new Map(deviceViews()));
  const [loadingModels, setLoadingModels] = useState(() => deviceViews().size === 0);
  const [inventoryRefresh, setInventoryRefresh] = useState(0);
  const previousInventoryKey = useRef(inventoryKey);
  const storedConfigs: ModelConfig[] = rows.flatMap(row => row.kind === "model_config_put"
    ? [{ configId: row.configId, name: row.name, entries: row.entries, ...(row.dynamic ? { dynamic: row.dynamic } : {}) }] : []);
  const storedIds = new Set(storedConfigs.map(config => config.configId));
  // Shown before it is saved: an empty Default is never written, since it would replace the account's own on every device.
  const unsavedDefault = !loaded || storedIds.has("default") ? [] : [defaultModelConfig()];
  const configs = [...unsavedDefault, ...storedConfigs, ...pendingConfigs.filter(config => !storedIds.has(config.configId))];
  const current = configs.find(config => config.configId === selected) ?? configs[0];
  const latest = useRef({ cloudModels, deviceViews, prepareDevices, replicaChanged });
  latest.current = { cloudModels, deviceViews, prepareDevices, replicaChanged };
  const options = useMemo(() => modelConfigOptions({ clouds, views, deviceName }), [clouds, views, deviceName]);

  useEffect(() => {
    let active = true;
    const prepare = latest.current.prepareDevices;
    const cached = new Map(latest.current.deviceViews());
    setLoadingModels(true);
    if (!prepare || previousInventoryKey.current !== inventoryKey) {
      setViews(cached);
    }
    previousInventoryKey.current = inventoryKey;
    void Promise.allSettled([
      latest.current.cloudModels().then(next => { if (active) setClouds(next); }),
      prepare?.((deviceId, view) => {
        if (active) setViews(previous => new Map(previous).set(deviceId, view));
      }).then(next => {
        if (!active) return;
        setViews(previous => {
          const merged = new Map(previous);
          for (const [deviceId, view] of next) merged.set(deviceId, view);
          return merged;
        });
      }),
    ]).then(() => { if (active) setLoadingModels(false); });
    return () => { active = false; };
  }, [inventoryKey, inventoryRefresh]);

  useEffect(() => {
    let active = true;
    const reload = () => {
      void replica.modelConfigs().then(async next => {
        if (!active) return;
        setRows(next);
        setLoaded(true);
        const storedIds = new Set(next.flatMap(row => row.kind === "model_config_put" ? [row.configId] : []));
        const stillPending = pendingRef.current.filter(config => !storedIds.has(config.configId));
        if (stillPending.length !== pendingRef.current.length) {
          pendingRef.current = stillPending;
          setPendingConfigs(stillPending);
        }
        const seeded = next.find(row => row.configId === "default");
        if (!seeded || (seeded.kind === "model_config_put" && !seeded.entries.length)) {
          // The default config starts with each device's best-fitting installed model.
          const prepare = latest.current.prepareDevices;
          const inventory = prepare ? await prepare().catch(() => new Map<string, DeviceView>()) : latest.current.deviceViews();
          const ids = DEFAULT_PROFILE_TEMPLATES.map(template => template.templateId);
          const locals = [...inventory].flatMap(([deviceId, view]) => autoLocalModel(deviceId, view, ids) ?? []);
          if (!active || !locals.length) return;
          await replica.putModelConfig(defaultModelConfig({ locals }));
          await latest.current.replicaChanged();
        }
      }).catch(failure => { if (active) setError(errorText(failure)); });
    };
    reload();
    const unsubscribe = subscribeReplica(reload);
    return () => { active = false; unsubscribe(); };
  }, [replica, subscribeReplica]);

  async function save(config: ModelConfig): Promise<void> {
    setError("");
    // An empty config cannot overflow memory, so a slow or offline device must not delay creating it.
    if (config.entries.length > 0) {
      await prepareDevices?.();
      const stored = await replica.modelConfigs();
      const next = stored.flatMap(row => row.kind === "model_config_put" && row.configId !== config.configId
        ? [{ configId: row.configId, entries: row.entries }] : []);
      next.push({ configId: config.configId, entries: config.entries });
      const message = await refuseMemoryOverflow({ replica, views: deviceViews(), configs: next });
      if (message) throw new Error(message);
    }
    await replica.putModelConfig(config);
    await replicaChanged();
  }

  const addConfig = () => {
    const known = new Map<string, { configId: string; name: string }>();
    for (const config of configs) known.set(config.configId, config);
    for (const config of pendingRef.current) known.set(config.configId, config);
    const created: ModelConfig = { ...nextConfigIdentity([...known.values()]), entries: [] };
    const nextPending = [...pendingRef.current, created];
    pendingRef.current = nextPending;
    setPendingConfigs(nextPending);
    setSelected(created.configId);
    setFocusId(created.configId);
    setError("");
    void save(created).catch(failure => {
      const remaining = pendingRef.current.filter(config => config.configId !== created.configId);
      pendingRef.current = remaining;
      setPendingConfigs(remaining);
      setError(errorText(failure));
      setSelected(currentId => currentId === created.configId ? "default" : currentId);
    });
  };

  return <SettingsSection title="Model configs" aria-label="Model configs" description="A profile runs the first model in its config that it can reach and that fits the free GPU memory on that computer."
    headerAction={<Button type="button" size="sm" variant="outline" aria-busy={pendingConfigs.length > 0} onClick={addConfig}><Plus aria-hidden="true" />New config</Button>}>
    {pendingConfigs.length > 0 ? <StatusText role="status">Creating config…</StatusText> : null}
    {configs.length > 1 ? <SettingsRow title="Config" description="Every signed-in device shares these configs."
      control={<SelectControl label="Config" value={current?.configId ?? ""} options={configs.map(config => ({ id: config.configId, label: config.name }))} onChange={setSelected} />} /> : null}
    {current ? <ConfigEditor key={`${current.configId}:${JSON.stringify(current.entries)}:${current.name}:${JSON.stringify(current.dynamic ?? null)}`}
      config={current}
      options={options} deviceName={deviceName} error={error} loadingModels={loadingModels} focusName={focusId === current.configId}
      onOpenPicker={() => { if (!loadingModels) setInventoryRefresh(value => value + 1); }}
      onSave={config => save(config).catch(failure => { setError(errorText(failure)); throw failure; })}
      onDelete={current.configId === "default" ? undefined : () => void replica.removeModelConfig(current.configId).then(replicaChanged).then(() => setSelected("default")).catch(failure => setError(errorText(failure)))} />
      : <SettingsRow title="Loading configs…" status={error ? <span role="alert" className="text-destructive">{error}</span> : undefined} />}
  </SettingsSection>;
}

function ConfigEditor({ config, options, deviceName, error, onSave, onDelete, loadingModels, onOpenPicker, focusName }: {
  config: ModelConfig;
  options: readonly Option[];
  deviceName(deviceId: string): string;
  error: string;
  onSave(config: ModelConfig): Promise<void>;
  onDelete?(): void;
  loadingModels: boolean;
  onOpenPicker(): void;
  focusName?: boolean;
}) {
  const [draft, setDraft] = useState(config);
  const [busy, setBusy] = useState(false);
  const dirty = JSON.stringify(draft) !== JSON.stringify(config);
  const byKey = useMemo(() => new Map(options.map(option => [modelPickerKey(option.candidate.reference), option])), [options]);
  const chosen = new Set(draft.entries.map(entryKey));
  const list = useMemo(() => buildModelPickerList(options.filter(option => !chosen.has(entryKey(option.entry))).map(option => option.candidate), { showOtherLocal: true }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [options, draft.entries]);
  const move = (index: number, direction: -1 | 1) => {
    const next = draft.entries.slice();
    const swap = index + direction;
    if (swap < 0 || swap >= next.length) return;
    [next[index], next[swap]] = [next[swap]!, next[index]!];
    setDraft({ ...draft, entries: next });
  };
  const label = (entry: ModelConfigEntry) => entry.kind === "cloud"
    ? (option => ({ title: option?.candidate.label ?? entry.model, detail: option?.candidate.connectionName ?? entry.provider }))(options.find(option => entryKey(option.entry) === entryKey(entry)))
    : { title: friendlyModelName(entry.model), detail: `${deviceName(entry.deviceId)} · ${entry.engine}` };

  return <>
    <SettingsRow title="Name" htmlFor={`config-name-${config.configId}`}
      control={<Input id={`config-name-${config.configId}`} className="w-60" value={draft.name} maxLength={128} required autoFocus={focusName}
        onChange={event => setDraft({ ...draft, name: event.target.value })} />} />
    <ToggleField label="Dynamic mode" selected={Boolean(draft.dynamic)}
      description="Each computer picks its best installed model that fits free GPU memory and these speed floors, shrinking to smaller models as other apps use the GPU. The models below are tried after those."
      onChange={on => setDraft(on ? { ...draft, dynamic: draft.dynamic ?? { ...DEFAULT_DYNAMIC_FLOORS } } : withoutDynamic(draft))} />
    {draft.dynamic ? <FloorsEditor configId={config.configId} floors={draft.dynamic} onChange={dynamic => setDraft({ ...draft, dynamic })} /> : null}
    <SettingsRow title="Models" description={draft.dynamic
      ? "Tried after this computer's own picks. Add a model from a connected provider or one installed on any of your devices."
      : "Tried in order. A local model that does not fit free GPU memory is skipped unless it is set to run slower. Add a model from a connected provider or one installed on any of your devices."}>
      {draft.entries.length ? <ol className="grid divide-y divide-border rounded-lg border border-border" aria-label="Entries">
        {draft.entries.map((entry, index) => {
          const text = label(entry);
          return <li key={entryKey(entry)} className="flex min-w-0 items-center gap-2 px-3 py-2">
            <span className="w-5 shrink-0 text-xs tabular-nums text-muted-foreground">{index + 1}</span>
            <span className="grid min-w-0 flex-1 gap-0.5">
              <span className="truncate text-sm text-foreground" title={entry.model}>{text.title}</span>
              <span className="truncate text-xs text-muted-foreground">{text.detail}</span>
            </span>
            {entry.kind === "local" && !draft.dynamic ? <SelectControl size="sm" className="w-36" label={`If ${text.title} does not fit`}
              value={entry.whenShort ?? "skip"} options={WHEN_SHORT_OPTIONS}
              onChange={value => setDraft({ ...draft, entries: draft.entries.map((item, at) => at !== index || item.kind !== "local" ? item
                : value === "slow" ? { ...item, whenShort: "slow" } : withoutWhenShort(item)) })} /> : null}
            <Badge variant="outline">{entry.kind === "cloud" ? "Cloud" : "Local"}</Badge>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="Move earlier" disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp aria-hidden="true" /></Button>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="Move later" disabled={index === draft.entries.length - 1} onClick={() => move(index, 1)}><ArrowDown aria-hidden="true" /></Button>
            <Button type="button" size="icon-sm" variant="ghost" aria-label={`Remove ${text.title}`} onClick={() => setDraft({ ...draft, entries: draft.entries.filter((_, item) => item !== index) })}><X aria-hidden="true" /></Button>
          </li>;
        })}
      </ol> : <StatusText>No models yet.</StatusText>}
      <div className="sm:w-72">
        <ModelPickerPopover label="Add model" triggerLabel="Add model…" list={list} disabled={draft.entries.length >= 16}
          showOtherLocal={false} onShowOtherLocalChange={() => undefined} onOpen={onOpenPicker}
          emptyText={loadingModels ? "Reading model inventories…" : options.some(option => option.candidate.available)
            ? "All available models are already in this config."
            : "No models are available. Connect a provider or a computer with installed models."}
          onSelect={candidate => {
            const option = byKey.get(modelPickerKey(candidate.reference));
            if (option) setDraft({ ...draft, entries: [...draft.entries, option.entry].slice(0, 16) });
          }} />
      </div>
    </SettingsRow>
    <SettingsFooter status={error ? <span role="alert" className="text-destructive">{error}</span> : dirty ? "Unsaved changes" : undefined}>
      {onDelete ? <Button type="button" size="sm" variant="ghost" onClick={onDelete}><Trash2 aria-hidden="true" />Delete config</Button> : null}
      <Button type="button" size="sm" variant="outline" disabled={!dirty || busy} onClick={() => setDraft(config)}>Discard</Button>
      <Button type="button" size="sm" disabled={!dirty || busy || !draft.name.trim()} onClick={() => {
        setBusy(true);
        void onSave(draft).catch(() => undefined).finally(() => setBusy(false));
      }}>Save config</Button>
    </SettingsFooter>
  </>;
}
