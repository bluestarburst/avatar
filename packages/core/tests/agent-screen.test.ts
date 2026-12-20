import { describe, expect, it } from "vitest";
import {
  AGENT_SCREEN_MAX_FRAME_BYTES,
  decodeAgentScreenFrame,
  encodeAgentScreenFrame,
  isAgentScreenFrameVisible,
} from "../src/conversation/agentScreen.js";

const frame = {
  conversationId: "conversation-1",
  runId: "run-1",
  captureId: "capture-1",
  dataUrl: "data:image/png;base64,aGVsbG8=",
};

describe("ephemeral Agent Screen frames", () => {
  it("keeps a completed computer-use capture inspectable in its chat", () => {
    expect(isAgentScreenFrameVisible(frame, "conversation-1", [{ runId: "run-1", state: "running" }])).toBe(true);
    expect(isAgentScreenFrameVisible(frame, "conversation-1", [{ runId: "run-1", state: "complete" }])).toBe(true);
    expect(isAgentScreenFrameVisible(frame, "conversation-2", [{ runId: "run-1", state: "complete" }])).toBe(false);
    expect(isAgentScreenFrameVisible(frame, "conversation-1", [{ runId: "run-2", state: "complete" }])).toBe(false);
    expect(isAgentScreenFrameVisible(frame, "conversation-1", [{ runId: "run-1", state: "queued" }])).toBe(false);
  });

  it("round-trips a capture without entering the durable conversation protocol", () => {
    expect(decodeAgentScreenFrame(encodeAgentScreenFrame(frame))).toEqual(frame);
  });

  it("rejects oversized or non-image payloads before transport delivery", () => {
    expect(() => encodeAgentScreenFrame({ ...frame, dataUrl: `data:image/png;base64,${"A".repeat(AGENT_SCREEN_MAX_FRAME_BYTES)}` }))
      .toThrow(/stream limit/);
    expect(() => encodeAgentScreenFrame({ ...frame, dataUrl: "data:text/html;base64,PGgxPg==" }))
      .toThrow(/Invalid agent screen frame/);
    expect(() => decodeAgentScreenFrame(new Uint8Array(AGENT_SCREEN_MAX_FRAME_BYTES + 1)))
      .toThrow(/size/);
  });

});
