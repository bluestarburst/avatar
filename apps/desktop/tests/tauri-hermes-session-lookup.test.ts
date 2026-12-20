// @vitest-environment happy-dom
// Existing native ACP load seam only; no Hermes/runtime or personal history.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));
import { TauriHermesHarnessAdapter } from "../src/tauriBridge.js";
beforeEach(() => Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true }));
afterEach(() => { native.invoke.mockReset(); Reflect.deleteProperty(window, "__TAURI_INTERNALS__"); });

it("does not claim an unknown persisted session after native load fails", async () => {
  const failure = new Error("Hermes session is no longer available.");
  native.invoke.mockRejectedValue(failure);
  const adapter = new TauriHermesHarnessAdapter(() => "unused");
  await expect(adapter.loadSession("persisted-session", { cwd: "/fixture" })).rejects.toBe(failure);
  expect(await adapter.listSessions()).toEqual([]);
  expect(native.invoke).toHaveBeenCalledExactlyOnceWith("assistant_desktop_harness_create_session", { sessionId: "persisted-session", cwd: "/fixture" });
});

it("does not publish a pending lookup before its exact native load succeeds", async () => {
  let resolve!: (value: string) => void;
  native.invoke.mockReturnValue(new Promise<string>(done => { resolve = done; }));
  const adapter = new TauriHermesHarnessAdapter(() => "unused");
  const pending = adapter.loadSession("persisted-session", { cwd: "/fixture" });
  expect(await adapter.listSessions()).toEqual([]);
  resolve("persisted-session");
  await expect(pending).resolves.toEqual({ sessionId: "persisted-session", cwd: "/fixture" });
  expect(await adapter.listSessions()).toEqual([{ sessionId: "persisted-session", cwd: "/fixture" }]);
});

it.each(["foreign-session", null, undefined])("rejects an uncorrelated native reply without inventing a session", async response => {
  native.invoke.mockResolvedValue(response);
  const adapter = new TauriHermesHarnessAdapter(() => "unused");
  await expect(adapter.loadSession("persisted-session")).rejects.toThrow("requested session");
  expect(await adapter.listSessions()).toEqual([]);
});

it("preserves known session metadata and cwd when reattachment fails", async () => {
  native.invoke.mockResolvedValueOnce("known-session").mockRejectedValueOnce(new Error("transport unavailable"));
  const adapter = new TauriHermesHarnessAdapter(() => "unused");
  await adapter.createSession({ metadata: { lineage: "fixture" } });
  await expect(adapter.loadSession("known-session", { cwd: "/new-fixture" })).rejects.toThrow("transport unavailable");
  expect(await adapter.listSessions()).toEqual([{ sessionId: "known-session", cwd: undefined, metadata: { lineage: "fixture" } }]);
});

it("accepts a canonical Bot Chat session upgrade within the assistant-companion profile while rejecting cross-profile mismatches", async () => {
  native.invoke.mockResolvedValueOnce("profile/assistant-companion/canonical-bot-chat");
  const adapter = new TauriHermesHarnessAdapter(() => "unused");
  await expect(adapter.loadSession("profile/assistant-companion/local-legacy", { cwd: "/fixture" })).resolves.toEqual({
    sessionId: "profile/assistant-companion/canonical-bot-chat",
    cwd: "/fixture",
  });
  expect(await adapter.listSessions()).toEqual([
    { sessionId: "profile/assistant-companion/canonical-bot-chat", cwd: "/fixture" },
  ]);

  native.invoke.mockResolvedValueOnce("profile/other-profile/canonical-bot-chat");
  await expect(adapter.loadSession("profile/assistant-companion/local-legacy")).rejects.toThrow("requested session");
});
