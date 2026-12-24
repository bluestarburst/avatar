import { expect, it } from "vitest";
import { createRemoteMotions } from "../src/remoteMotion.js";

const delta = (part: object) => ({
  kind: "stream_delta" as const, conversationId: "chat", runId: "run", messageId: "reply", streamSequence: 1,
  deltaKind: "tool" as const, emittedAt: "2026-07-13T12:00:00.000Z",
  part: { kind: "tool", partId: "p", ordinal: 0, status: "final", toolCallId: "call-1", toolId: "avatar_motion", title: "avatar_motion: wave",
    toolStatus: "succeeded", summary: null, resultText: 'Playing "wave" for 2.6 seconds. Reply in one short sentence.',
    providerId: null, fabricAuditId: null, ...part },
}) as Parameters<ReturnType<typeof createRemoteMotions>>[0];

it("repeats a motion played on another computer once, and only when it played", () => {
  const motions = createRemoteMotions();
  expect(motions(delta({ toolStatus: "running", resultText: null }))).toBeUndefined();
  expect(motions(delta({ toolCallId: "call-2", resultText: '{"error": "The avatar overlay is not open."}' }))).toBeUndefined();
  expect(motions(delta({ toolCallId: "call-3", toolId: "terminal" }))).toBeUndefined();
  expect(motions(delta({}))).toEqual({ name: "wave", seconds: 2.6 });
  expect(motions(delta({}))).toBeUndefined();
});
