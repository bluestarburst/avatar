// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { BrowserMeshSnapshot } from "@assistant/core/browser";
import { EnrolledDevices } from "../src/components/EnrolledDevices.js";

afterEach(cleanup);

const rowNames = () => [...screen.getByRole("region", { name: "Your devices" }).querySelectorAll("[data-device]")].map(row => row.getAttribute("data-device"));
async function pick(user: ReturnType<typeof userEvent.setup>, device: string, item: string) {
  await user.click(screen.getByRole("button", { name: `Options for ${device}` }));
  await user.click(await screen.findByRole("menuitem", { name: item }));
}
const listed = (deviceId: string, name: string, platform: string) => ({ deviceId, name, platform, lastSeenAt: "2026-12-20T10:00:00.000Z" });
const account = (...devices: ReturnType<typeof listed>[]) => ({ devices, removedDevices: [], onRemove: vi.fn(async () => undefined), onRestore: vi.fn(async () => undefined) });

const host = {
  deviceId: "product-host", displayName: "Windows-Host", platform: "win32",
  arch: "x64", hostname: "host", trust: "paired", lastSeenAt: "", capabilities: [],
} as const;
const snapshot: BrowserMeshSnapshot = {
  localDevice: { ...host, deviceId: "self", displayName: "MacBook", platform: "darwin", capabilities: [] },
  connectedDevices: [],
  llmDevices: [],
  accountDevices: [
    { deviceId: host.deviceId, openRtcDeviceId: "host-local-id", displayName: host.displayName, platform: host.platform, online: true },
    { deviceId: "phone", openRtcDeviceId: "phone-local-id", displayName: "iPhone", platform: "ios", online: false },
  ],
};

it("lists every enrolled device equally, with no chat-computer choice", async () => {
  render(<EnrolledDevices snapshot={snapshot} localDeviceId="self" pairedDevices={[]} />);
  expect(rowNames()).toHaveLength(3);
  for (const name of ["MacBook", "Windows-Host", "iPhone"]) expect(screen.getAllByText(name).length).toBeGreaterThan(0);
  expect(screen.queryByRole("button", { name: /Use .* for chats|Use this computer/u })).toBeNull();
  expect(screen.queryByText("Chat computer")).toBeNull();
});

it("hides offline unpaired OpenRTC presence ghosts unless the cloud ledger still lists them", async () => {
  const ghosted: BrowserMeshSnapshot = {
    ...snapshot,
    accountDevices: [
      ...(snapshot.accountDevices ?? []),
      {
        deviceId: "old-host",
        openRtcDeviceId: "old-host-local",
        displayName: "Windows-Host",
        platform: "windows",
        online: false,
      },
      {
        deviceId: "old-phone",
        openRtcDeviceId: "old-phone-local",
        displayName: "iPhone",
        platform: "ios",
        online: false,
      },
    ],
  };
  const { rerender } = render(<EnrolledDevices snapshot={ghosted} localDeviceId="self" pairedDevices={[]} hostReady />);
  // Without the cloud ledger, presence inventory still lists every offline peer.
  expect(rowNames()).toHaveLength(5);

  rerender(<EnrolledDevices
    snapshot={ghosted}
    localDeviceId="self"
    pairedDevices={[]}
    hostReady
    account={account(listed("phone", "iPhone", "ios"), listed("product-host", "Windows-Host", "windows"))}
  />);
  // Ledger allowlist drops the superseded Windows-Host / iPhone installation ids.
  expect(rowNames()).toHaveLength(3);
  expect(screen.getAllByText("Windows-Host")).toHaveLength(1);
  expect(screen.getAllByText("iPhone")).toHaveLength(1);
});

it("names a device whose history forked while there is still access to act on", () => {
  const access = {
    deviceId: "host-local-id", hostDeviceId: "self", signingPublicKey: "{}",
    pairingEpoch: "epoch", pairedAt: "2026-08-08T12:00:00Z",
  };
  const forked = [
    { deviceId: host.deviceId, displayName: "Windows-Host", revoked: false },
    { deviceId: "retired", displayName: "Old identity", revoked: false },
  ];
  const props = { snapshot, localDeviceId: "self", forked, onRevoke: vi.fn(), onRestore: vi.fn() };
  const { rerender } = render(<EnrolledDevices {...props} pairedDevices={[access]} />);
  expect(screen.getByRole("alert").textContent).toMatch(/^History from Windows-Host forked and will recover automatically/u);
  rerender(<EnrolledDevices {...props} pairedDevices={[access]} forked={[{ deviceId: host.deviceId, displayName: "Windows-Host", revoked: true }]} />);
  expect(screen.queryByRole("alert")).toBeNull();
  rerender(<EnrolledDevices {...props} pairedDevices={[{ ...access, revokedAt: "2026-08-09T12:00:00Z" }]} />);
  expect(screen.queryByRole("alert")).toBeNull();
  rerender(<EnrolledDevices {...props} pairedDevices={[]} forked={[{ deviceId: "self", displayName: "MacBook", revoked: false }]} />);
  expect(screen.getByRole("alert").textContent).toMatch(/^This computer's history was restored or forked and is recovering automatically/u);
});

it("counts the presence-only desktop, offline phone and this computer once, with separate route and access state", async () => {
  const access = {
    deviceId: "host-local-id", hostDeviceId: "self", signingPublicKey: "{}",
    pairingEpoch: "epoch", pairedAt: "2026-08-08T12:00:00Z",
  };
  const onRevoke = vi.fn(async () => undefined);
  const props = { pairedDevices: [access], onRevoke, onRestore: vi.fn() };
  const { rerender } = render(<EnrolledDevices {...props} snapshot={snapshot} />);
  expect(rowNames()).toHaveLength(3);
  expect(screen.getAllByText("Windows-Host")).toHaveLength(1);
  expect(screen.getByText("Online")).toBeTruthy();
  expect(screen.getByText("Offline")).toBeTruthy();
  expect(screen.queryByText("Connected")).toBeNull();
  rerender(<EnrolledDevices {...props} snapshot={{ ...snapshot, connectedDevices: [{ ...host, capabilities: [] }] }} />);
  expect(screen.getByText("Connected")).toBeTruthy();
  const user = userEvent.setup();
  await pick(user, "Windows-Host", "Revoke access");
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Revoke access" }));
  expect(onRevoke).toHaveBeenCalledWith("host-local-id");
});

it("only offers removing offline remote devices, confirms removal, and renders them again if they reconnect", async () => {
  const onRemove = vi.fn(async () => undefined);
  const connectedHost = { ...host, deviceId: "connected-host", displayName: "Studio PC" };
  const initialSnapshot: BrowserMeshSnapshot = {
    ...snapshot,
    connectedDevices: [connectedHost],
    accountDevices: [
      ...(snapshot.accountDevices ?? []),
      {
        deviceId: connectedHost.deviceId,
        openRtcDeviceId: "connected-local-id",
        displayName: connectedHost.displayName,
        platform: connectedHost.platform,
        online: true,
      },
    ],
  };

  // While hostReady is false or accountDevices is missing, remote devices are Unknown and cannot be removed.
  const { rerender } = render(
    <EnrolledDevices snapshot={{ ...initialSnapshot, accountDevices: undefined }} localDeviceId="self" pairedDevices={[{
      deviceId: "phone", hostDeviceId: "self", signingPublicKey: "{}",
      pairingEpoch: "epoch", pairedAt: "2026-08-08T12:00:00Z",
    }]} hostReady={false} onRemove={onRemove} />,
  );
  expect(screen.getByText("Unknown")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Options for /u })).toBeNull();

  // Once ready with roster delivered, only the Offline device has a Remove button.
  rerender(<EnrolledDevices snapshot={initialSnapshot} localDeviceId="self" pairedDevices={[]} hostReady onRemove={onRemove} />);
  expect(screen.queryByRole("button", { name: "Options for MacBook" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Options for Windows-Host" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Options for Studio PC" })).toBeNull();
  const user = userEvent.setup();
  await pick(user, "iPhone", "Remove");
  const dialog = screen.getByRole("alertdialog");
  expect(within(dialog).getByText("Remove offline device?")).toBeTruthy();
  expect(within(dialog).getByText(/pairs again automatically/u)).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Remove device" }));
  expect(onRemove).toHaveBeenCalledExactlyOnceWith("phone");
  expect(screen.getByRole("status").textContent).toBe("Offline device removed. It will reappear if it connects again.");

  // OpenRTC still lists the offline device; this computer forgets it until it connects.
  rerender(<EnrolledDevices snapshot={initialSnapshot} localDeviceId="self" pairedDevices={[]} forgotten={["phone", "phone-local-id"]} hostReady onRemove={onRemove} />);
  expect(screen.queryByText("iPhone")).toBeNull();

  const reconnectedPhone: BrowserMeshSnapshot = {
    ...initialSnapshot,
    connectedDevices: [
      ...initialSnapshot.connectedDevices,
      { ...host, deviceId: "phone", displayName: "iPhone", platform: "ios" },
    ],
    accountDevices: initialSnapshot.accountDevices?.map(d => d.deviceId === "phone" ? { ...d, online: true } : d),
  };
  rerender(<EnrolledDevices snapshot={reconnectedPhone} localDeviceId="self" pairedDevices={[]} forgotten={["phone", "phone-local-id"]} hostReady onRemove={onRemove} />);
  expect(screen.getByText("iPhone")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Options for iPhone" })).toBeNull();
});

it("refuses removal if an offline device comes online while the confirmation dialog is open", async () => {
  const onRemove = vi.fn(async () => undefined);
  const { rerender } = render(
    <EnrolledDevices snapshot={snapshot} localDeviceId="self" pairedDevices={[]} hostReady onRemove={onRemove} />,
  );
  const user = userEvent.setup();
  await pick(user, "iPhone", "Remove");

  // Device comes online before user confirms.
  const onlineSnapshot: BrowserMeshSnapshot = {
    ...snapshot,
    accountDevices: snapshot.accountDevices?.map(d => d.deviceId === "phone" ? { ...d, online: true } : d),
  };
  rerender(<EnrolledDevices snapshot={onlineSnapshot} localDeviceId="self" pairedDevices={[]} hostReady onRemove={onRemove} />);

  const dialog = screen.getByRole("alertdialog");
  await user.click(within(dialog).getByRole("button", { name: "Remove device" }));
  expect(onRemove).not.toHaveBeenCalled();
  expect(within(dialog).getByRole("alert").textContent).toBe("Only offline devices can be removed.");
});

it("shows each account device once, matched by either id, with the ones OpenRTC no longer lists", () => {
  render(<EnrolledDevices snapshot={snapshot} localDeviceId="self" hostReady forgotten={["phone"]}
    account={account(listed("self", "MacBook", "macos"), listed("host-local-id", "Windows-Host", "windows"), listed("phone", "iPhone", "ios"), listed("tablet", "iPad", "ios"))} />);
  expect(rowNames()).toEqual(["self", "tablet", "phone", "product-host"]);
  expect(screen.getAllByText(/^iOS · last seen /u)).toHaveLength(2);
  expect(screen.queryByRole("button", { name: "Options for MacBook" })).toBeNull();
});

it("removes an account device everywhere, by its account id, after confirming", async () => {
  const onRemove = vi.fn();
  const ledger = account(listed("host-local-id", "Windows-Host", "windows"));
  render(<EnrolledDevices snapshot={snapshot} localDeviceId="self" hostReady onRemove={onRemove} account={ledger} />);
  const user = userEvent.setup();
  await pick(user, "Windows-Host", "Remove");
  expect(ledger.onRemove).not.toHaveBeenCalled();
  await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Remove device" }));
  expect(ledger.onRemove).toHaveBeenCalledExactlyOnceWith("host-local-id");
  expect(onRemove).not.toHaveBeenCalled();
});

it("keeps every known device listed when the account ledger fails to load", () => {
  render(<EnrolledDevices snapshot={snapshot} localDeviceId="self" hostReady account={{ ...account(), notice: "Devices could not be loaded." }} />);
  expect(rowNames()).toHaveLength(3);
  expect(screen.getByRole("alert").textContent).toBe("Devices could not be loaded.");
});
