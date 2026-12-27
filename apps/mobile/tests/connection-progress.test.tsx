// @vitest-environment happy-dom
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MobileConversation, type MobileConversationMessage } from "../src/MobileApp.js";
import { connectionProgress, useSteadyProgress } from "../src/connectionProgress.js";
import { ARRIVED_AFTER_MS, MESSAGE_ENTER_CLASS, useMessageEntrances } from "../src/messageMotion.js";

afterEach(cleanup);

const host = { deviceId: "desk", openRtcDeviceId: "o-desk", displayName: "Studio Desktop", platform: "windows" as const, online: true };
const view = (change: Partial<Parameters<typeof connectionProgress>[0]> = {}) => ({
  workspaceStatus: "offline" as const, enrollmentStatus: "enrolled" as const, enrolledHostDeviceId: "desk",
  meshStatus: { state: "ready" as const }, accountDevices: [host], ...change,
});

describe("connection progress", () => {
  it("says what the phone is doing while it is trying", () => {
    expect(connectionProgress(view({ meshStatus: undefined, accountDevices: undefined }))).toBe("Reconnecting…");
    expect(connectionProgress(view({ meshStatus: { state: "retrying" } }))).toBe("Reconnecting…");
    expect(connectionProgress(view())).toBe("Reconnecting to Studio Desktop…");
    expect(connectionProgress(view({ workspaceStatus: "syncing" }))).toBe("Syncing messages…");
  });

  it("never spins for a computer that is off, a failed start or a parked connection", () => {
    expect(connectionProgress(view({ accountDevices: [{ ...host, online: false }] }))).toBeUndefined();
    expect(connectionProgress(view({ meshStatus: undefined, connectionMessage: "Secure device access could not start." }))).toBeUndefined();
    expect(connectionProgress(view({ meshStatus: { state: "parked" } }))).toBeUndefined();
    for (const workspaceStatus of ["current", "error"] as const) expect(connectionProgress(view({ workspaceStatus }))).toBeUndefined();
  });

  describe("on screen", () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it("shows at once on launch, and later only for a sync that lasts", () => {
      const { result, rerender } = renderHook(({ progress }) => useSteadyProgress(progress), { initialProps: { progress: "Reconnecting…" as string | undefined } });
      expect(result.current).toBe("Reconnecting…");
      rerender({ progress: undefined });
      act(() => { vi.advanceTimersByTime(1_000); });
      expect(result.current).toBeUndefined();
      rerender({ progress: "Syncing messages…" });
      act(() => { vi.advanceTimersByTime(200); });
      rerender({ progress: undefined });
      act(() => { vi.advanceTimersByTime(1_000); });
      expect(result.current).toBeUndefined();
      rerender({ progress: "Syncing messages…" });
      act(() => { vi.advanceTimersByTime(1_000); });
      expect(result.current).toBe("Syncing messages…");
    });
  });
});

describe("message entrances", () => {
  const entering = (first: string[]) => {
    let time = 0;
    const hook = renderHook(({ ids }) => useMessageEntrances(ids, () => time), { initialProps: { ids: first } });
    return { hook, wait: (ms: number) => { time += ms; }, moving: (ids: string[]) => ids.filter((id) => hook.result.current.of(id)) };
  };

  it("brings in the newest messages on launch and then only what is sent or synced", () => {
    const { hook, wait, moving } = entering(["a", "b"]);
    expect(moving(["a", "b"])).toEqual(["a", "b"]);
    wait(ARRIVED_AFTER_MS + 1);
    hook.rerender({ ids: ["a", "b", "c"] });
    expect(moving(["a", "b", "c"])).toEqual(["c"]);
    expect(hook.result.current.arrivals).toBe(1);
  });

  it("leaves older history, and a reply that moves from its stream to the log, still", () => {
    const { hook, wait, moving } = entering(["c", "d"]);
    wait(ARRIVED_AFTER_MS + 1);
    hook.rerender({ ids: ["a", "b", "c", "d"] });
    hook.rerender({ ids: ["a", "b", "c"] });
    hook.rerender({ ids: ["a", "b", "c", "d"] });
    expect(moving(["a", "b", "c", "d"])).toEqual([]);
    expect(hook.result.current.arrivals).toBe(0);
  });

  it("brings another conversation in as a new one", () => {
    const { hook, wait, moving } = entering(["a"]);
    wait(ARRIVED_AFTER_MS + 1);
    hook.rerender({ ids: ["x", "y"] });
    expect(moving(["x", "y"])).toEqual(["x", "y"]);
  });
});

describe("the chat", () => {
  const turn = (index: number): MobileConversationMessage => ({ id: `m-${index}`, role: index % 2 ? "assistant" : "user", text: `Message ${index}`, status: "final" });
  const chat = (count: number, change: Partial<Parameters<typeof MobileConversation>[0]> = {}) =>
    <MobileConversation messages={Array.from({ length: count }, (_, index) => turn(index))} busy={false} hasActiveConversation onSpeak={() => undefined} onStopSpeaking={() => undefined} {...change} />;

  it.each([4, 500])("shows progress after the last of %i messages, and takes it away", (count) => {
    const { rerender } = render(chat(count, { progress: "Syncing messages…" }));
    const line = screen.getByRole("status");
    expect(line.textContent).toBe("Syncing messages…");
    expect(screen.getByText(`Message ${count - 1}`).compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    rerender(chat(count));
    expect(screen.queryByText("Syncing messages…")).toBeNull();
  });

  it("keeps the rows of a stored history in place when the full, long one arrives", () => {
    const stored = Array.from({ length: 40 }, (_, index) => turn(460 + index));
    const { container, rerender } = render(chat(0, { messages: stored }));
    const row = container.querySelector('[data-message-id="m-499"]');
    expect(row?.className).toBe(MESSAGE_ENTER_CLASS);
    rerender(chat(500));
    expect(container.querySelector('[data-message-id="m-499"]')).toBe(row);
    expect(container.querySelectorAll("[data-message-id]")).toHaveLength(40);
  });
});
