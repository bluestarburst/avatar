import { describe, expect, it } from "vitest";

import { hasActiveFabricTool } from "../src/fabricApprovalWatch.js";

describe("Fabric approval watch", () => {
  const projection = (toolId: string, toolStatus = "running", runState = "running") => ({
    runs: [{ runId: "run-1", state: runState }],
    streaming: [{ runId: "run-1", parts: [{
      kind: "tool", toolId, title: `${toolId}: call`, toolStatus,
    }] }],
  });

  it("does not read the owner credential for ordinary chat or Hermes tools", () => {
    expect(hasActiveFabricTool([{
      runs: [{ runId: "run-1", state: "running" }],
      streaming: [{ runId: "run-1", parts: [{ kind: "text" }] }],
    }])).toBe(false);
    expect(hasActiveFabricTool([projection("read_file")])).toBe(false);
  });

  it("starts watching when an active Fabric MCP tool needs approval", () => {
    expect(hasActiveFabricTool([projection("mcp__fabric__pluto_search")])).toBe(true);
    expect(hasActiveFabricTool([projection("mcp_fabric_pluto_search", "approval_required")])).toBe(true);
    expect(hasActiveFabricTool([{
      runs: [{ runId: "run-1", state: "running" }],
      streaming: [{ runId: "run-1", parts: [{
        kind: "tool", toolId: "tool", title: "mcp__fabric__pluto_search: query",
        toolStatus: "running",
      }] }],
    }])).toBe(true);
  });

  it("stops after the Fabric tool or run completes", () => {
    expect(hasActiveFabricTool([projection("mcp__fabric__pluto_search", "succeeded")])).toBe(false);
    expect(hasActiveFabricTool([projection("mcp__fabric__pluto_search", "running", "completed")])).toBe(false);
  });
});
