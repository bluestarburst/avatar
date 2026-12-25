import { describe, expect, it } from "vitest";

import { selfConfigApproval, sharedFileApprovals } from "../src/selfConfigApprovals.js";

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

  it("gives the phone only changes to files, and only with every file named", () => {
    const row = (id: string, command: string, value: string) => ({ id, title: "Move this file?", detail: "No other file is replaced.", command,
      summary: [{ label: "Move", value }, { label: "On", value: "DESK" }] });
    expect(sharedFileApprovals([row("a", "", "C:\\a.txt → C:\\b\\a.txt"), row("b", "avatar models pull x", "x"), row("c", "", "x".repeat(70_000))])).toEqual([
      { id: "self-config:a", title: "Move this file?", description: "No other file is replaced.", command: "Move: C:\\a.txt → C:\\b\\a.txt\nOn: DESK" },
    ]);
  });
});
