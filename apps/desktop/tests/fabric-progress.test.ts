import { describe, expect, it } from "vitest";
import { normalizeFabricToolProgress } from "../src/fabricProgress.js";

describe("Fabric delegated child progress", () => {
  it("projects only bounded safe child-run fields into a conversation tool part", () => {
    expect(normalizeFabricToolProgress({
      _meta: {
        "app.openrtc.fabric/progress": {
          protocolVersion: "2026-07-16",
          requestId: "fabric-call-1",
          sequence: 2,
          stage: "child_status",
          message: "Delegated Hermes task is running",
          structuredContent: {
            toolId: "agent.delegate",
            parentRunId: "parent-1",
            childRunId: "child-1",
            sourceHarnessId: "hermes:desktop-a:default",
            targetHarnessId: "hermes:desktop-b:default",
            status: "running",
            secretOutput: "must-not-project",
          },
        },
      },
    })).toEqual({
      toolCallId: "child-1",
      toolId: "agent.delegate",
      title: "Delegated task",
      status: "running",
      message: "Delegated Hermes task is running",
      parentRunId: "parent-1",
      childRunId: "child-1",
      sourceHarnessId: "hermes:desktop-a:default",
      targetHarnessId: "hermes:desktop-b:default",
    });
  });

  it("rejects unrelated or malformed progress metadata", () => {
    expect(normalizeFabricToolProgress({ _meta: { "app.openrtc.fabric/progress": {
      requestId: "call-1",
      structuredContent: { toolId: "filesystem.delete", childRunId: "child-1" },
    } } })).toBeUndefined();
    expect(normalizeFabricToolProgress({ _meta: { "app.openrtc.fabric/progress": {
      requestId: "call-1",
      structuredContent: { toolId: "agent.delegate", childRunId: "../../bad" },
    } } })).toBeUndefined();
  });
});
