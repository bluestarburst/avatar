// @vitest-environment happy-dom

import { cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountDeviceRoster, accountDeviceNotice, useAccountDeviceLedger } from "../src/AccountDevices.js";

const account = vi.hoisted(() => ({ listed: [] as { deviceId: string; name?: string }[], refuse: false, registered: [] as string[], denial: null as object | null, listeners: new Set<() => void>() }));
vi.mock("@assistant/core/auth", async (original) => ({
  ...await original<object>(),
  listAccountDevices: async () => ({ devices: [...account.listed], removedDevices: [], limit: 5, atLimit: false, tier: "free" }),
  registerAccountDevice: async (deviceId: string) => {
    account.registered.push(deviceId);
    if (account.refuse) {
      account.denial = { reason: "device-revoked", message: "This device was removed from the account." };
      for (const listener of account.listeners) listener();
      throw new Error("refused");
    }
    account.listed = [...account.listed.filter(device => device.deviceId !== deviceId), { deviceId, name: "Desk" }];
  },
  lastAccountEntitlementDenial: () => account.denial,
  subscribeAccountEntitlementDenial: (listener: () => void) => {
    account.listeners.add(listener);
    return () => account.listeners.delete(listener);
  },
}));

afterEach(() => {
  cleanup();
  Object.assign(account, { listed: [], refuse: false, registered: [], denial: null });
});

const devices = [
  { deviceId: "phone", name: "Morgan's phone", platform: "ios", lastSeenAt: "2026-12-01T15:04:00.000Z" },
  { deviceId: "laptop", name: "Old laptop", platform: "macos", lastSeenAt: "2026-11-02T08:30:00.000Z" },
];

describe("account device roster", () => {
  it("shows the name, platform, and last seen time, and removes a stale device", async () => {
    const onRemove = vi.fn(async () => undefined);
    render(<AccountDeviceRoster devices={devices} localDeviceId="phone" notice={accountDeviceNotice({ atLimit: true, limit: 5 })} onRemove={onRemove} />);

    expect(screen.getByText("Morgan's phone")).toBeTruthy();
    expect(screen.getByText("This device")).toBeTruthy();
    expect(screen.getByText(/macOS · last seen .*2026/)).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("5-device limit");
    expect(screen.getAllByRole("button", { name: /^Remove / })).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Remove Old laptop" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove device" }));
    await waitFor(() => expect(onRemove).toHaveBeenCalledWith("laptop"));
    expect((await screen.findByRole("status")).textContent).toBe("Old laptop was removed.");
  });

  it("restores a removed device, but not the one in use", async () => {
    const onRestore = vi.fn(async () => undefined);
    const removed = (deviceId: string, name: string) => ({ deviceId, name, platform: "windows", lastSeenAt: "2026-12-18T10:00:00.000Z", removedAt: "2026-12-18T11:00:00.000Z" });
    render(<AccountDeviceRoster devices={devices} removedDevices={[removed("desk", "Studio PC"), removed("phone", "This phone")]} localDeviceId="phone" onRestore={onRestore} />);

    expect(screen.queryByRole("button", { name: "Restore This phone" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Restore Studio PC" }));
    await waitFor(() => expect(onRestore).toHaveBeenCalledWith("desk"));
  });
});

describe("account device ledger", () => {
  it("adds this computer when the account list does not have it", async () => {
    account.listed = [{ deviceId: "laptop" }];
    const { result } = renderHook(() => useAccountDeviceLedger("Desk", "desk"));
    await waitFor(() => expect(result.current.devices.map(device => device.deviceId)).toEqual(["laptop", "desk"]));
    expect(account.registered).toEqual(["desk"]);
  });

  it("leaves a listed computer alone", async () => {
    account.listed = [{ deviceId: "desk", name: "Desk" }];
    const { result } = renderHook(() => useAccountDeviceLedger("Desk", "desk"));
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(account.registered).toEqual([]);
  });

  it("renames a computer that is listed under an old name", async () => {
    account.listed = [{ deviceId: "desk", name: "Computer" }];
    const { result } = renderHook(() => useAccountDeviceLedger("Desk", "desk"));
    await waitFor(() => expect(result.current.devices).toEqual([{ deviceId: "desk", name: "Desk" }]));
    expect(account.registered).toEqual(["desk"]);
  });

  it("asks only once when the account refuses a removed computer", async () => {
    account.listed = [{ deviceId: "laptop" }];
    account.refuse = true;
    const { result } = renderHook(() => useAccountDeviceLedger("Desk", "desk"));
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.devices.map(device => device.deviceId)).toEqual(["laptop"]);
    expect(account.registered).toEqual(["desk"]);
  });
});
