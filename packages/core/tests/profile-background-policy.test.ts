import { describe, expect, it } from "vitest";
import { backgroundPolicyProblem } from "../src/conversation.js";
import { NativeReplicationStore } from "../src/conversation/replicated/nativeReplicationStore.js";

const policy = { purpose: "curiosity", enabled: true, ownerDeviceId: "desktop-1", idleSeconds: 300, intervalMinutes: 180 };
const template = (overrides: Record<string, unknown> = {}) => ({
  templateId: "curiosity", displayName: "Curiosity", description: "", instructions: "", protected: false,
  spawnDeviceIds: ["desktop-1"], modelConfigId: "default", startingTemplate: null, background: policy, ...overrides,
});

describe("background profile policy", () => {
  it("accepts a policy whose purpose is its template and whose owner is its only computer", () => {
    expect(backgroundPolicyProblem("curiosity", ["desktop-1"], policy)).toBeNull();
    expect(backgroundPolicyProblem("personality", ["desktop-1"], { ...policy, purpose: "personality", idleSeconds: 60, intervalMinutes: 1440 })).toBeNull();
  });

  it.each([
    ["a purpose that is not the template", "builder", ["desktop-1"], policy, /must be its purpose/],
    ["an unknown purpose", "dreaming", ["desktop-1"], { ...policy, purpose: "dreaming" }, /curiosity or personality/],
    ["no owner", "curiosity", [], { ...policy, ownerDeviceId: "" }, /owner desktop/],
    ["an owner that is not the only computer", "curiosity", ["desktop-1", "desktop-2"], policy, /only on its owner/],
    ["any computer", "curiosity", [], policy, /only on its owner/],
    ["a short idle wait", "curiosity", ["desktop-1"], { ...policy, idleSeconds: 59 }, /idleSeconds/],
    ["a fractional idle wait", "curiosity", ["desktop-1"], { ...policy, idleSeconds: 300.5 }, /idleSeconds/],
    ["a long interval", "curiosity", ["desktop-1"], { ...policy, intervalMinutes: 1441 }, /intervalMinutes/],
    ["an extra field", "curiosity", ["desktop-1"], { ...policy, input: "turns" }, /exactly/],
    ["a non-boolean switch", "curiosity", ["desktop-1"], { ...policy, enabled: "yes" }, /true or false/],
  ])("refuses %s", (_name, templateId, spawn, value, message) => {
    expect(backgroundPolicyProblem(templateId, spawn, value)).toMatch(message);
  });

  it("is read from the native store and rejected there when invalid", async () => {
    const rows = [{ kind: "profile_template_put", template: template() }];
    const invoke = async (request: { type: string }) => request.type === "initialize"
      ? { accountWorkspaceId: "aw-1", localDeviceId: "desktop-1", writerId: "desktop-1", authoringBlocked: false }
      : rows;
    const store = await NativeReplicationStore.open(invoke as never, "account", "Desk");
    expect((await store.profileTemplates())[0]).toEqual(rows[0]);
    rows[0] = { kind: "profile_template_put", template: template({ spawnDeviceIds: [] }) };
    await expect(store.profileTemplates()).rejects.toThrow(/only on its owner/);
    // Ordinary profiles have no policy at all.
    const { background: _omitted, ...ordinary } = template({ templateId: "builder", spawnDeviceIds: [] });
    rows[0] = { kind: "profile_template_put", template: ordinary };
    expect((await store.profileTemplates())[0]).toEqual(rows[0]);
  });
});
