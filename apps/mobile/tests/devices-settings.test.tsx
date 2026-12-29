// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useForgottenDevices } from "@assistant/ui";
import { DevicesSettings } from "../src/settings/DevicesSettings.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const online = [{ id: "desk", name: "Studio Desktop", status: "online" as const, hasLlm: true, routable: true }];
const account = [
  { deviceId: "desk", openRtcDeviceId: "rtc-desk", displayName: "Studio Desktop", platform: "windows" as const, online: true },
  { deviceId: "laptop", openRtcDeviceId: "rtc-laptop", displayName: "Old Laptop", platform: "macos" as const, online: false },
  { deviceId: "phone", openRtcDeviceId: "rtc-phone", displayName: "This phone", platform: "ios" as const, online: false },
];

describe("mobile Devices settings", () => {
  it("removes an offline device after confirmation, and never offers removal for online devices or this phone", async () => {
    const onRemove = vi.fn(async () => undefined);
    render(<DevicesSettings devices={online} accountDevices={account} localDeviceId="phone" enrolledHostDeviceId="desk" onRemove={onRemove} />);

    expect(screen.getByText("Studio Desktop")).toBeTruthy();
    expect(screen.queryByText("This phone")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Remove" })).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(onRemove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Remove device" }));

    await waitFor(() => expect(onRemove).toHaveBeenCalledWith("laptop"));
    await waitFor(() => expect(screen.queryByRole("group", { name: "Remove Old Laptop" })).toBeNull());
  });

  it("keeps the confirmation open and shows why when removal fails", async () => {
    const onRemove = vi.fn(async () => { throw new Error("Only offline devices can be removed."); });
    render(<DevicesSettings devices={online} accountDevices={account} localDeviceId="phone" onRemove={onRemove} />);

    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove device" }));

    expect((await screen.findByRole("alert")).textContent).toBe("Only offline devices can be removed.");
    expect(screen.getByRole("group", { name: "Remove Old Laptop" })).toBeTruthy();
  });

  it("shows each account device once with its live status, and hides offline ghosts outside the account", () => {
    const ghosts = [
      ...account,
      { deviceId: "ghost", openRtcDeviceId: "rtc-ghost", displayName: "Old Laptop", platform: "macos" as const, online: false },
    ];
    render(<DevicesSettings devices={online} accountDevices={ghosts} localDeviceId="phone" enrolledHostDeviceId="desk" account={{
      devices: [["phone", "This phone"], ["rtc-desk", "Studio Desktop"], ["laptop", "Old Laptop"]].map(([deviceId, name]) => ({ deviceId: deviceId!, name: name!, platform: "macos", lastSeenAt: "2026-12-20T10:00:00.000Z" })),
      removedDevices: [], onRemove: vi.fn(), onRestore: vi.fn(),
    }} />);
    expect(screen.getAllByText("Studio Desktop")).toHaveLength(1);
    expect(screen.getByText("online · answering chats")).toBeTruthy();
    expect(screen.getByText(/^macOS · last seen /u)).toBeTruthy();
    expect(screen.getAllByText("Old Laptop")).toHaveLength(1);
    expect(screen.queryByText("ghost")).toBeNull();
  });

  it("hides a removed device across reloads and restores it when it comes online", async () => {
    function List({ laptopOnline = false }: { laptopOnline?: boolean }) {
      const accountDevices = account.map(device => device.deviceId === "laptop"
        ? { ...device, online: laptopOnline }
        : device);
      const [forgotten, forget] = useForgottenDevices({ accountDevices, connectedDevices: [] });
      return <DevicesSettings devices={online} accountDevices={accountDevices} localDeviceId="phone"
        forgotten={forgotten} onRemove={async id => forget([id])} />;
    }

    const first = render(<List />);
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(screen.getByText("Hide Old Laptop on this phone until it comes online again?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove device" }));
    await waitFor(() => expect(screen.queryByText("Old Laptop")).toBeNull());
    first.unmount();

    const reopened = render(<List />);
    expect(screen.queryByText("Old Laptop")).toBeNull();
    reopened.rerender(<List laptopOnline />);
    expect(screen.getByText("Old Laptop")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    reopened.rerender(<List />);
    expect(screen.getByText("Old Laptop")).toBeTruthy();
  });
});
