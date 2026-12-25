import { describe, expect, it } from "vitest";

import { selfConfigApproval } from "../src/selfConfigApprovals.js";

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
});
