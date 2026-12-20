import { describe, expect, it } from "vitest";
import { hermesComputerUseCaptureId } from "../src/tauriBridge.js";

const captureId = "computer_use_0123456789abcdef0123456789abcdef.png";

describe("Hermes computer-use screen projection", () => {
  it("loads the text-only auxiliary-vision reference even when display fields are truncated", () => {
    const calls = new Set<string>();
    hermesComputerUseCaptureId({ sessionUpdate: "tool_call", toolCallId: "capture", title: "computer_use: capture" }, calls);
    expect(hermesComputerUseCaptureId({ sessionUpdate: "tool_call_update", toolCallId: "capture", status: "completed",
      content: [{ type: "content", content: { type: "text", text: "computer_use result\n- ... more fields truncated" } }],
      rawOutput: JSON.stringify({ screenshot_path: captureId }),
    }, calls)).toBe(captureId);
  });

  it("accepts only a completed capture from the matching computer-use call", () => {
    const calls = new Set<string>();
    expect(hermesComputerUseCaptureId({
      sessionUpdate: "tool_call", toolCallId: "call-1", title: "computer_use: capture",
    }, calls)).toBeUndefined();
    expect(hermesComputerUseCaptureId({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      status: "completed",
      content: [{
        type: "content",
        content: {
          type: "text",
          text: `computer_use result\n- **meta:**\n  - **screenshot_path:** /hermes/cache/images/${captureId}`,
        },
      }],
    }, calls)).toBe(captureId);
    expect(calls.size).toBe(0);
  });

  it("rejects unrelated tools, forged names, failures, and repeated completions", () => {
    const calls = new Set<string>();
    hermesComputerUseCaptureId({
      sessionUpdate: "tool_call", toolCallId: "other", title: "read_file",
    }, calls);
    expect(hermesComputerUseCaptureId({
      sessionUpdate: "tool_call_update", toolCallId: "other", status: "completed",
      rawOutput: JSON.stringify({ meta: { screenshot_path: `/cache/images/${captureId}` } }),
    }, calls)).toBeUndefined();
    hermesComputerUseCaptureId({
      sessionUpdate: "tool_call", toolCallId: "capture", title: "computer_use",
    }, calls);
    expect(hermesComputerUseCaptureId({
      sessionUpdate: "tool_call_update", toolCallId: "capture", status: "failed",
      rawOutput: JSON.stringify({ meta: { screenshot_path: `/cache/images/${captureId}` } }),
    }, calls)).toBeUndefined();
    expect(hermesComputerUseCaptureId({
      sessionUpdate: "tool_call_update", toolCallId: "capture", status: "completed",
      rawOutput: JSON.stringify({ meta: { screenshot_path: `/cache/images/${captureId}` } }),
    }, calls)).toBeUndefined();
  });

  it("rejects paths outside the capture filename shape", () => {
    const calls = new Set<string>();
    hermesComputerUseCaptureId({
      sessionUpdate: "tool_call", toolCallId: "capture", title: "computer_use",
    }, calls);
    expect(hermesComputerUseCaptureId({
      sessionUpdate: "tool_call_update", toolCallId: "capture", status: "completed",
      rawOutput: JSON.stringify({ meta: { screenshot_path: "/private/secret.txt" } }),
    }, calls)).toBeUndefined();
  });

  it("reads the current Hermes ACP multimodal capture event without rawOutput", () => {
    const calls = new Set<string>();
    hermesComputerUseCaptureId({
      sessionUpdate: "tool_call", toolCallId: "capture", title: "computer_use",
    }, calls);
    expect(hermesComputerUseCaptureId({
      sessionUpdate: "tool_call_update", toolCallId: "capture", status: "completed",
      content: [{
        type: "content",
        content: {
          type: "text",
          text: `computer_use result\n- **_multimodal:** True\n- **text_summary:** capture mode=vision 3456x2234 app=screen window='Full screen (composited)'\n- **meta:**\n  - **screenshot_path:** /hermes/cache/images/${captureId}`,
        },
      }],
    }, calls)).toBe(captureId);
  });

  it("projects a normalized receipt only for its matching computer call, once", () => {
    const calls = new Set<string>();
    const receipt = { assetId: "a".repeat(64), mimeType: "image/png", byteLength: 20 };
    const completed = { sessionUpdate: "tool_call_update", toolCallId: "capture",
      status: "completed", resultImages: [receipt], content: [] };
    expect(hermesComputerUseCaptureId(completed, calls)).toBeUndefined();
    hermesComputerUseCaptureId({ sessionUpdate: "tool_call", toolCallId: "capture", title: "computer_use" }, calls);
    expect(hermesComputerUseCaptureId(completed, calls)).toBe(`result-image:${receipt.assetId}`);
    expect(hermesComputerUseCaptureId(completed, calls)).toBeUndefined();
    hermesComputerUseCaptureId({ sessionUpdate: "tool_call", toolCallId: "capture", title: "computer_use" }, calls);
    expect(hermesComputerUseCaptureId({ ...completed, resultImages: [{ ...receipt, assetId: "../unsafe" }] }, calls)).toBeUndefined();
  });
});
