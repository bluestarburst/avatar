import { describe, expect, it } from "vitest";

import { selfConfigApproval, heldSelfConfigApprovals } from "../src/selfConfigApprovals.js";

describe("self-configuration approval card", () => {
  it("shows the agent's exact command with once-only choices", () => {
    const approval = selfConfigApproval({
      id: "7f3a",
      title: "Download model qwen3:4b?",
      detail: "Downloads the model.",
      command: "avatar models pull qwen3:4b",
      summary: [{ label: "Model", value: "qwen3:4b" }],
    });
    expect(approval).toMatchObject({
      id: "self-config:7f3a",
      kind: "self-config",
      command: "avatar models pull qwen3:4b",
      summary: [{ label: "Model", value: "qwen3:4b" }],
    });
    expect(selfConfigApproval({ id: "f", title: "Move this file to the trash?", detail: "", command: "", summary: [] }).badge).toBe("Your files");
    // Approval is bound to one command, so a session or permanent grant makes no sense.
    expect(approval.allowSession).toBeUndefined();
    expect(approval.allowAlways).toBeUndefined();
  });

  it("gives the phone each change whole, and keeps one too long to show on this computer", () => {
    const row = (id: string, command: string, value: string) => ({ id, title: "Move this file?", detail: "No other file is replaced.", command,
      summary: [{ label: "Move", value }, { label: "On", value: "DESK" }] });
    const once = { title: "Move this file?", allowSession: false, allowAlways: false };
    expect(heldSelfConfigApprovals([row("a", "", "C:\\a.txt → C:\\b\\a.txt"), row("b", "avatar models pull x", "x"),
      row("c", "", "x".repeat(70_000)), row("d", "avatar config apply", "x".repeat(16_000))])).toEqual([
      { ...once, permissionRequestId: "self-config:a", description: "No other file is replaced.", command: "Move: C:\\a.txt → C:\\b\\a.txt\nOn: DESK" },
      { ...once, permissionRequestId: "self-config:b", description: "No other file is replaced.\nMove: x\nOn: DESK", command: "avatar models pull x" },
    ]);
  });
});
