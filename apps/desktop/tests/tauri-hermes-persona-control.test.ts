// @vitest-environment happy-dom
// Mock qualification of the existing native actor management seam, not live Hermes file behavior.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));
import { TauriHermesHarnessAdapter } from "../src/tauriBridge.js";

const revision = `sha256:${"a".repeat(64)}`;
const snapshot = { exists: true, content: "You are a helpful assistant.", revision,
  capability: { version: 1, conflictScope: "assistant_actor", maxBytes: 65536 } };
const response = { status: "ok", activation: "new_sessions", conflictScope: "assistant_actor", snapshot };
beforeEach(() => { Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true }); });
afterEach(() => { native.invoke.mockReset(); Reflect.deleteProperty(window, "__TAURI_INTERNALS__"); });
function adapterWith(value: unknown) {
  native.invoke.mockImplementation(async command => command === "assistant_desktop_hermes_management_request" ? value : undefined);
  return new TauriHermesHarnessAdapter(() => "fixture-model");
}

it("reads persona through GET on the existing actor management path", async () => {
  const adapter = adapterWith(response);
  expect(await adapter.readPersona()).toEqual(response);
  expect(native.invoke.mock.calls).toEqual([
    ["assistant_desktop_harness_start", { selectedModel: undefined }],
    ["assistant_desktop_hermes_management_request", { method: "GET", path: "/assistant/persona", profile: null, body: null, idempotencyKey: null }],
  ]);
});

it("replaces persona through PUT with expected revision and preserves new-session activation", async () => {
  const result = { ...response, changed: true, backupRevision: revision };
  const adapter = adapterWith(result);
  const request = { content: "Updated persona", expectedRevision: revision };
  expect(await adapter.replacePersona(request)).toEqual(result);
  expect(native.invoke.mock.calls).toEqual([
    ["assistant_desktop_harness_start", { selectedModel: undefined }],
    ["assistant_desktop_hermes_management_request", { method: "PUT", path: "/assistant/persona", profile: null, body: request, idempotencyKey: null }],
  ]);
});

it("returns a typed conflict snapshot without prompting or permission commands", async () => {
  const conflict = { ...response, status: "conflict", snapshot: { ...snapshot, content: "Changed elsewhere", revision: `sha256:${"b".repeat(64)}` } };
  const adapter = adapterWith(conflict);
  expect(await adapter.replacePersona({ content: "New content", expectedRevision: revision })).toEqual(conflict);
  expect(native.invoke.mock.calls.map(([command]) => command)).toEqual(["assistant_desktop_harness_start", "assistant_desktop_hermes_management_request"]);
});

it.each([
  { content: "x".repeat(65537), expectedRevision: revision },
  { content: "🙂".repeat(16385), expectedRevision: revision },
  { content: "valid", expectedRevision: "sha256:bad" },
  { content: "valid", expectedRevision: `sha256:${"A".repeat(64)}` },
  { content: "valid", expectedRevision: "" },
])("rejects invalid replacement before invoking the native actor", async request => {
  const adapter = adapterWith(response);
  await expect(adapter.replacePersona(request)).rejects.toThrow("replacement is invalid");
  expect(native.invoke).not.toHaveBeenCalled();
});

it.each([
  null,
  { ...response, status: "fabricated" },
  { ...response, activation: "immediate" },
  { ...response, conflictScope: "global" },
  { ...response, snapshot: null },
  { ...response, snapshot: { ...snapshot, exists: "true" } },
  { ...response, snapshot: { ...snapshot, content: "x".repeat(65537) } },
  { ...response, snapshot: { ...snapshot, content: "🙂".repeat(16385) } },
  { ...response, snapshot: { ...snapshot, revision: "bad" } },
  { ...response, snapshot: { ...snapshot, capability: { ...snapshot.capability, version: 2 } } },
  { ...response, snapshot: { ...snapshot, capability: { ...snapshot.capability, maxBytes: 65537 } } },
  { ...response, snapshot: { ...snapshot, capability: { ...snapshot.capability, conflictScope: "global" } } },
])("rejects malformed or oversized native persona responses", async value => {
  const adapter = adapterWith(value);
  await expect(adapter.readPersona()).rejects.toThrow(/persona (response|snapshot) is invalid/);
  expect(native.invoke.mock.calls).toHaveLength(2);
});

it.each(["invalid", "unavailable", "unsupported"])("preserves explicit %s status without inventing a persona snapshot", async status => {
  const value = { status, activation: "new_sessions", conflictScope: "assistant_actor" };
  expect(await adapterWith(value).readPersona()).toEqual(value);
});
