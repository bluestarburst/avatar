import { StrictMode } from "react";
// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HostUpdatesSettings } from "../../../packages/ui/src/HostUpdatesSettings.js";
import type { HostMaintenanceRequest, HostMaintenanceResult } from "@assistant/core/conversation";

afterEach(cleanup);
const ready: HostMaintenanceResult = { product: "Avatar", currentVersion: "0.2.0", availableVersion: "0.3.0",
  operationId: "88888888-8888-4888-8888-888888888888", phase: "ready", message: "Ready for confirmation" };

it("reconnect reads status without restarting; updates require confirmation and a completed preparation", async () => {
  let resolvePreparation!: (value: HostMaintenanceResult) => void;
  let preparing: Extract<HostMaintenanceRequest, { action: "prepare_update" }> | undefined;
  const request = vi.fn(async (input: HostMaintenanceRequest): Promise<HostMaintenanceResult> => {
    if (input.action === "status") return ready;
    if (input.action === "check") return { ...ready, phase: "idle", operationId: null };
    if (input.action === "prepare_update") { preparing = input; return new Promise(resolve => { resolvePreparation = resolve; }); }
    return { ...ready, operationId: "operationId" in input ? input.operationId : null, phase: "restarting", message: "Restart requested" };
  });
  const user = userEvent.setup();
  render(<StrictMode><HostUpdatesSettings remote hostId="desktop" hostName="GPU desktop" connected request={request} /></StrictMode>);
  await screen.findByRole("button", { name: "Restart to finish" });
  expect(request.mock.calls.map(([input]) => input.action)).toEqual(["status"]);
  await user.click(screen.getByRole("button", { name: "Check for updates" }));
  await user.click(await screen.findByRole("button", { name: "Install 0.3.0" }));
  expect(request).toHaveBeenCalledTimes(2); // Opening confirmation is not an update.
  expect(screen.getByText(/GPU desktop.*briefly disconnect/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Update and restart" }));
  await screen.findByText(/Downloading and verifying/);
  expect(request.mock.calls.map(([input]) => input.action)).toEqual(["status", "check", "prepare_update"]);
  expect(screen.getByRole("button", { name: "Restart host" }).hasAttribute("disabled")).toBe(true);
  resolvePreparation({ ...ready, operationId: preparing!.operationId });
  await screen.findByText("Restart requested");
  expect(screen.getByRole("button", { name: "Restart host" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("button", { name: "Refresh status" }).hasAttribute("disabled")).toBe(false);
  expect(request.mock.calls.map(([input]) => input.action)).toEqual(["status", "check", "prepare_update", "execute"]);
  expect(request.mock.calls.at(-1)?.[0]).toEqual({ action: "execute", operationId: preparing!.operationId });
});

it("does not confirm a prepared update after the user switches to a different host", async () => {
  let resolve!: (value: HostMaintenanceResult) => void;
  let operationId = "";
  const first = vi.fn(async (input: HostMaintenanceRequest): Promise<HostMaintenanceResult> => {
    if (input.action === "prepare_update") { operationId = input.operationId; return new Promise(done => { resolve = done; }); }
    return { ...ready, phase: "idle", operationId: null };
  });
  const second = vi.fn(async (): Promise<HostMaintenanceResult> => ({ ...ready, phase: "idle", operationId: null }));
  const user = userEvent.setup();
  const view = render(<HostUpdatesSettings hostId="first-host" hostName="First host" connected request={first} />);
  await user.click(await screen.findByRole("button", { name: "Install 0.3.0" }));
  await user.click(screen.getByRole("button", { name: "Update and restart" }));
  await waitFor(() => expect(operationId).not.toBe(""));
  view.rerender(<HostUpdatesSettings hostId="second-host" hostName="Second host" connected request={second} />);
  resolve({ ...ready, operationId });
  await waitFor(() => expect(first).toHaveBeenCalledTimes(2));
  expect(first.mock.calls.some(([input]) => input.action === "execute")).toBe(false);
  expect(second.mock.calls).toHaveLength(1);
  expect(second.mock.calls[0]).toEqual([{ action: "status" }]); // Only a status read migrates.
});
