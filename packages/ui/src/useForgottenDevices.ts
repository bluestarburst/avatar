import { useEffect, useState } from "react";
import type { BrowserMeshSnapshot } from "@assistant/core/browser";

const storageKey = "assistant.devices.forgotten.v1";
type DeviceInventory = Pick<BrowserMeshSnapshot, "accountDevices" | "connectedDevices">;

export function reachableDeviceIds(inventory: DeviceInventory): Set<string> {
  const ids = new Set(inventory.connectedDevices.map(device => device.deviceId));
  for (const device of inventory.accountDevices ?? []) {
    if (device.online) ids.add(device.deviceId).add(device.openRtcDeviceId);
  }
  return ids;
}

function readForgottenDevices(): string[] {
  try {
    const saved: unknown = JSON.parse(globalThis.localStorage?.getItem(storageKey) ?? "[]");
    return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export function useForgottenDevices(inventory: DeviceInventory) {
  const [forgotten, setForgotten] = useState(readForgottenDevices);

  useEffect(() => {
    if (!forgotten.length) return;
    const reachable = reachableDeviceIds(inventory);
    const next = forgotten.filter(id => !reachable.has(id));
    if (next.length !== forgotten.length) setForgotten(next);
  }, [forgotten, inventory]);

  useEffect(() => {
    try {
      globalThis.localStorage?.setItem(storageKey, JSON.stringify(forgotten));
    } catch { /* Keep the choice for this session. */ }
  }, [forgotten]);

  function forgetDevices(ids: readonly string[]) {
    setForgotten(current => [...new Set([...current, ...ids])].sort());
  }

  return [forgotten, forgetDevices] as const;
}
