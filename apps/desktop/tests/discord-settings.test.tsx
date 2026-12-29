// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DiscordSettings } from "../src/components/DiscordSettings.js";
import type { HermesDiscordGateway, HermesDiscordStatus } from "@assistant/adapters/browser";

afterEach(() => { cleanup(); vi.useRealTimers(); });
const off: HermesDiscordStatus = { supported: true, enabled: false, configured: false, connected: false,
  state: "disabled", botTokenSet: false, allowedUserIds: [] };

it("refreshes native failures automatically, observes an explicit restart, and cancels observation on unmount", async () => {
  vi.useFakeTimers();
  const enabled = { ...off, enabled: true, configured: true, botTokenSet: true, allowedUserIds: ["123456789012345678"], state: "pending_restart" };
  const status = vi.fn().mockResolvedValueOnce(enabled).mockResolvedValue({ ...enabled, state: "startup_failed", error: "Message Content Intent is disabled." });
  const restart = vi.fn<HermesDiscordGateway["restart"]>(() => new Promise(() => {}));
  const gateway = { status, restart, configure: vi.fn(), check: vi.fn() };
  const view = render(<DiscordSettings gateway={gateway} />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByText("Connecting to Discord…")).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(3000));
  expect(screen.getByRole("alert").textContent).toContain("Message Content Intent");
  expect(gateway.configure).not.toHaveBeenCalled();
  expect(restart).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Restart messaging gateway" }));
  expect(restart).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Restarting Hermes messaging gateway…")).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(9000));
  expect(status).toHaveBeenCalledTimes(2); // No overlapping background reads during the operation.
  const signal = restart.mock.calls[0]?.[0]?.signal;
  view.unmount();
  expect(signal?.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(9000);
  expect(status).toHaveBeenCalledTimes(2);
});

it("opens setup without enabling anything; saves once, masks and clears the token, then disables without removing it", async () => {
  let resolve!: (value: Awaited<ReturnType<HermesDiscordGateway["configure"]>>) => void;
  const configured = { ...off, configured: true, botTokenSet: true, allowedUserIds: ["123456789012345678"] };
  const configure = vi.fn<HermesDiscordGateway["configure"]>(() => new Promise(done => { resolve = done; }));
  const gateway = { status: vi.fn(async () => off), configure, check: vi.fn(), restart: vi.fn() };
  const user = userEvent.setup(); render(<DiscordSettings gateway={gateway} />);
  const toggle = await screen.findByRole("switch", { name: "Message Avatar on Discord" });
  expect((toggle as HTMLInputElement).checked).toBe(false);
  await user.click(toggle);
  expect(configure).not.toHaveBeenCalled();
  await user.click(screen.getByText("Step-by-step Discord setup"));
  expect(screen.getByRole("list", { name: "Discord setup steps" }).children).toHaveLength(6);
  expect(screen.getByRole("link", { name: "Discord Developer Portal" }).getAttribute("href")).toBe("https://discord.com/developers/applications");
  expect(screen.getByText(/Please set up Discord messaging/)).toBeTruthy();
  expect(screen.getByText(/Never paste your token into chat/)).toBeTruthy();
  const token = screen.getByLabelText("Bot token") as HTMLInputElement;
  expect(token.type).toBe("password");
  await user.type(token, "test.discord.token");
  await user.type(screen.getByLabelText("Allowed Discord user IDs"), "123456789012345678");
  await user.click(screen.getByRole("button", { name: "Save and enable Discord" }));
  expect((toggle as HTMLInputElement).disabled).toBe(true);
  expect(configure).toHaveBeenCalledExactlyOnceWith({ enabled: true, botToken: "test.discord.token", allowedUserIds: ["123456789012345678"] }, expect.objectContaining({ signal: expect.any(AbortSignal), onProgress: expect.any(Function) }));
  resolve({ status: { ...configured, enabled: true, connected: true }, restarting: true, outcome: "connected", message: "Your settings are active." });
  await screen.findByText("Connected to Discord");
  await user.click(screen.getByRole("button", { name: "Set up Discord" }));
  expect((screen.getByLabelText("Bot token") as HTMLInputElement).value).toBe("");
  await user.click(toggle);
  expect(configure.mock.calls.at(-1)?.[0]).toEqual({ enabled: false });
  resolve({ status: configured, restarting: true, outcome: "disabled", message: "Discord is off." });
  await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(false));
});

it("reconciles a failed change read-only instead of auto-enabling or restarting again", async () => {
  const configured = { ...off, configured: true, botTokenSet: true, allowedUserIds: ["123456789012345678"] };
  const status = vi.fn().mockResolvedValueOnce(configured).mockResolvedValue({ ...configured, enabled: true });
  const configure = vi.fn(async () => { throw new Error("Change could not be confirmed."); });
  const user = userEvent.setup(); render(<DiscordSettings gateway={{ status, configure, check: vi.fn(), restart: vi.fn() }} />);
  await user.click(await screen.findByRole("switch", { name: "Message Avatar on Discord" }));
  await screen.findByRole("alert");
  expect(configure).toHaveBeenCalledTimes(1);
  expect(status).toHaveBeenCalledTimes(2);
  expect((screen.getByRole("switch", { name: "Message Avatar on Discord" }) as HTMLInputElement).checked).toBe(true);
});
