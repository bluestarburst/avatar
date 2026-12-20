import { describe, expect, it } from "vitest";
import { acceptsAgentScreenFrame } from "../src/browserMeshChat.js";

const frame = {
  conversationId: "chat-1",
  runId: "run-1",
  captureId: "capture-1",
  dataUrl: "data:image/png;base64,aGVsbG8=",
};

describe("remote Agent Screen admission", () => {
  it("accepts only the enrolled host for the selected conversation", () => {
    expect(acceptsAgentScreenFrame(frame, "desktop-1", "desktop-1", "chat-1")).toBe(true);
    expect(acceptsAgentScreenFrame(frame, "desktop-2", "desktop-1", "chat-1")).toBe(false);
    expect(acceptsAgentScreenFrame(frame, "desktop-1", undefined, "chat-1")).toBe(false);
    expect(acceptsAgentScreenFrame(frame, "desktop-1", "desktop-1", "chat-2")).toBe(false);
  });
});
