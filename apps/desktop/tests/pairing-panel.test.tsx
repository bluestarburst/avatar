// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DeviceAccessPanel } from "../src/components/DeviceAccessPanel.js";

afterEach(cleanup);

describe("desktop device access panel", () => {
  it("requires confirmation before revoking account-scoped access", async () => {
    const user = userEvent.setup();
    const onRevoke = vi.fn(async () => undefined);
    render(
      <DeviceAccessPanel
        hostReady
        devices={[{ id: "mobile-physical", name: "iPhone", phone: true, access: {
          deviceId: "mobile-physical",
          hostDeviceId: "desktop",
          signingPublicKey: "{}",
          pairingEpoch: "enrollment-1",
          pairedAt: "2026-08-08T12:00:00.000Z",
        } }]}
        onRevoke={onRevoke}
        onRestore={vi.fn()}
      />,
    );

    expect(screen.queryByText(/QR|deep link|pairing link/i)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Options for iPhone" }));
    await user.click(await screen.findByRole("menuitem", { name: "Revoke access" }));
    expect(onRevoke).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Revoke access" }));
    expect(onRevoke).toHaveBeenCalledWith("mobile-physical");
  });

  it("requires confirmation to restore access and keeps failures visible for retry", async () => {
    const user = userEvent.setup();
    const revokedAt = "2026-09-24T03:02:09.832Z";
    const onRestore = vi.fn().mockRejectedValueOnce(new Error("Storage is unavailable.")).mockResolvedValueOnce(undefined);
    render(<DeviceAccessPanel hostReady devices={[{ id: "mobile-physical", name: "iPhone", phone: true, access: {
      deviceId: "mobile-physical", hostDeviceId: "desktop", signingPublicKey: "{}",
      pairingEpoch: "enrollment-1", pairedAt: "2026-08-08T12:00:00.000Z", revokedAt,
    } }]} onRevoke={vi.fn()} onRestore={onRestore} />);
    await user.click(screen.getByRole("button", { name: "Options for iPhone" }));
    await user.click(await screen.findByRole("menuitem", { name: "Allow access again" }));
    expect(onRestore).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onRestore).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Options for iPhone" }));
    await user.click(await screen.findByRole("menuitem", { name: "Allow access again" }));
    await user.click(screen.getByRole("button", { name: "Allow access again", exact: true }));
    expect(onRestore).toHaveBeenCalledWith("mobile-physical", revokedAt);
    expect(screen.getByRole("alert").textContent).toContain("Storage is unavailable.");
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Allow access again", exact: true }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Access allowed");
  });
});
