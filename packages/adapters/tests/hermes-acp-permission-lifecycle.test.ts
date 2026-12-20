import { describe, expect, it } from "vitest";
import { HermesAcpPermissionLifecycle } from "../src/hermes/acpPermissionLifecycle.js";

const request = (id: string, kind = "edit") => ({ id: 0, params: { toolCall: { toolCallId: id, kind } } });
const update = (id: string, status = "failed") => ({ sessionUpdate: "tool_call_update", toolCallId: id, status });

describe("Hermes ACP permission lifecycle", () => {
  it.each([["edit-approval-1", "edit"], ["perm-check-1", "execute"]])(
    "classifies only observed terminal permission notifications for %s", (id, kind) => {
      const lifecycle = new HermesAcpPermissionLifecycle();
      expect(lifecycle.observe("tool_call_update", update(id))).toBe(false);
      expect(lifecycle.observe("permission_request", request(id, kind))).toBe(false);
      expect(lifecycle.observe("tool_call_update", update(id, "pending"))).toBe(false);
      for (const status of ["completed", "failed", "cancelled"]) {
        expect(lifecycle.observe("tool_call_update", update(id, status))).toBe(true);
      }
      expect(lifecycle.observe("tool_call_update", update("tc-real"))).toBe(false);
      expect(lifecycle.observe("tool_call_update", update("edit-approval-2"))).toBe(false);
    },
  );

  it.each([true, false])("preserves a real execution even when its id resembles a permission (header first: %s)", (headerFirst) => {
    const lifecycle = new HermesAcpPermissionLifecycle();
    const header = () => lifecycle.observe("tool_call", { sessionUpdate: "tool_call", toolCallId: "edit-approval-1" });
    if (headerFirst) header();
    lifecycle.observe("permission_request", request("edit-approval-1"));
    if (!headerFirst) header();
    expect(lifecycle.observe("tool_call_update", update("edit-approval-1"))).toBe(false);
  });

  it("does not carry synthetic ids across prompts or consume RPC ids", () => {
    const first = new HermesAcpPermissionLifecycle();
    const second = new HermesAcpPermissionLifecycle();
    const payload = request("edit-approval-1");
    first.observe("permission_request", payload);
    expect(first.observe("tool_call_update", update("edit-approval-1"))).toBe(true);
    expect(second.observe("tool_call_update", update("edit-approval-1"))).toBe(false);
    expect(payload.id).toBe(0);
  });

  it.each([null, [], {}, request("tc-real"), request("edit-approval-1", "execute"), request("perm-check-1", "edit")])(
    "preserves malformed or unknown permission traffic %#", (payload) => {
      const lifecycle = new HermesAcpPermissionLifecycle();
      expect(lifecycle.observe("permission_request", payload)).toBe(false);
      expect(lifecycle.observe("tool_call_update", update("edit-approval-1"))).toBe(false);
      expect(lifecycle.observe("tool_call_update", update("perm-check-1"))).toBe(false);
    },
  );

  it("preserves traffic if per-prompt bookkeeping overflows", () => {
    const lifecycle = new HermesAcpPermissionLifecycle();
    for (let i = 0; i <= 1_024; i++) lifecycle.observe("permission_request", request(`edit-approval-${i}`));
    expect(lifecycle.observe("tool_call_update", update("edit-approval-1"))).toBe(false);
  });
});
