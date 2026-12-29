import { useEffect, useRef, useState } from "react";
import type { NativeReplicationStore } from "@assistant/core/conversation";
import type { BrowserMeshSnapshot } from "@assistant/core/browser";
import { Badge, SelectControl, SettingsRow, cn } from "../design/index.js";
import type { DeviceView } from "./deviceSettingsSnapshot.js";
import { memoryProfile, planDeviceMemory } from "./deviceMemoryPlan.js";

export interface SettingsDeviceChoice {
  id: string;
  name: string;
  online: boolean;
  local?: boolean;
  phone?: boolean;
}

interface DevicePresence {
  deviceId: string;
  displayName?: string;
  platform?: BrowserMeshSnapshot["localDevice"]["platform"];
}

/** Enrolled devices, this computer first. Online follows the mesh snapshot; there is no reconnect timer. */
export function settingsDeviceChoices(input: {
  localDeviceId?: string;
  localName?: string;
  account?: readonly (DevicePresence & { online?: boolean })[];
  connected?: readonly DevicePresence[];
}): SettingsDeviceChoice[] {
  const localId = input.localDeviceId;
  const connected = new Set((input.connected ?? []).map((device) => device.deviceId));
  const names = new Map<string, string>();
  const platforms = new Map<string, BrowserMeshSnapshot["localDevice"]["platform"]>();
  for (const device of input.account ?? []) if (device.displayName) names.set(device.deviceId, device.displayName);
  for (const device of input.connected ?? []) if (device.displayName) names.set(device.deviceId, device.displayName);
  for (const device of [...(input.account ?? []), ...(input.connected ?? [])]) {
    if (device.platform) platforms.set(device.deviceId, device.platform);
  }
  const ids = new Set([...(input.account ?? []).map((device) => device.deviceId), ...connected]);
  if (localId) ids.add(localId);
  const onlineAccount = new Set((input.account ?? []).filter((device) => device.online).map((device) => device.deviceId));
  const choices = [...ids].map((id): SettingsDeviceChoice => ({
    id,
    name: names.get(id) && names.get(id) !== id ? names.get(id)! : id === localId ? (input.localName || "This computer") : `Device ${id.slice(0, 8)}`,
    online: id === localId || connected.has(id) || onlineAccount.has(id),
    local: id === localId,
    phone: platforms.get(id) === "ios" || platforms.get(id) === "android",
  }));
  choices.sort((a, b) => Number(b.local) - Number(a.local) || a.name.localeCompare(b.name));
  return choices.length ? choices : [{ id: "this-computer", name: input.localName || "This computer", online: true, local: true }];
}

/** The same online computers Settings → Computer can ask for a live inventory. */
export function modelInventoryDeviceIds(devices: readonly SettingsDeviceChoice[]): string[] {
  return devices.filter(device => device.online && !device.local && !device.phone).map(device => device.id).sort();
}

export function SettingsDeviceSelector({ devices, value, plain, onChange }: {
  devices: readonly SettingsDeviceChoice[];
  value: string;
  /** Only the computer's name, and nothing when there is one computer. */
  plain?: boolean;
  onChange(id: string): void;
}) {
  if (devices.length < 2) return null;
  return <div className={cn("flex flex-wrap items-center gap-2 text-sm text-muted-foreground", !plain && "px-5")}>
    {plain ? null : <span>Settings for</span>}
    <SelectControl label="Device" size="sm" className="w-auto min-w-36 max-w-full" value={value} onChange={onChange}
      options={devices.map((device) => ({ id: device.id, label: device.name, description: device.local ? "This device" : device.online ? "Online" : "Offline" }))} />
  </div>;
}

export function formatBytes(value: number | null): string {
  if (value === null) return "unavailable";
  if (value < 1024 ** 3) return `${Math.round(value / (1024 ** 2))} MB`;
  return `${(value / 1024 ** 3).toFixed(1)} GB`;
}

export function DeviceMemoryMeter({ deviceId, view, replica }: {
  deviceId: string;
  view: DeviceView;
  replica: Pick<NativeReplicationStore, "profileTemplates" | "modelConfigs">;
}) {
  const [text, setText] = useState("");
  const [overflow, setOverflow] = useState(false);
  const [used, setUsed] = useState(0);
  const [budget, setBudget] = useState(0);
  useEffect(() => {
    let active = true;
    void Promise.all([replica.profileTemplates(), replica.modelConfigs()]).then(([templates, configs]) => {
      if (!active) return;
      const plan = planDeviceMemory({
        deviceId,
        view,
        profiles: templates.flatMap((row) => row.kind === "profile_template_put" ? [memoryProfile(row.template)] : []),
        configs: configs.flatMap((row) => row.kind === "model_config_put" ? [{ configId: row.configId, entries: row.entries }] : []),
      });
      setText(plan?.missingMeasurements && !plan.overflow
        ? "Memory use is unmeasured for one or more configured models."
        : plan?.reason ?? "");
      setOverflow(Boolean(plan?.overflow));
      setUsed(plan?.usedBytes ?? 0);
      setBudget(plan?.missingMeasurements && !plan.overflow ? 0 : plan?.budgetBytes ?? 0);
    }, () => { if (active) setText(""); });
    return () => { active = false; };
  }, [deviceId, view, replica]);
  if (!text) return null;
  const share = budget > 0 ? Math.min(1, used / budget) : 0;
  return <SettingsRow title="Memory used by models" description={text}
    control={overflow ? <Badge variant="error">Does not fit</Badge> : undefined}>
    {budget > 0 ? <div role="meter" aria-label="Local model memory" aria-valuemin={0} aria-valuemax={budget} aria-valuenow={Math.min(used, budget)}
      className="h-1.5 w-full overflow-hidden rounded-full bg-hover-strong">
      <div className={cn("h-full rounded-full transition-[width]", overflow ? "bg-destructive" : "bg-primary")} style={{ width: `${Math.round(share * 100)}%` }} />
    </div> : null}
  </SettingsRow>;
}
