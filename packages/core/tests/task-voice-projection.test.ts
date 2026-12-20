import { expect, it } from "vitest";
import { projectTaskVoiceStatus } from "../src/presentation/taskVoiceProjection.js";
import type { CanonicalConversationMessage, ConversationRunSummary } from "../src/conversation/workspaceProtocol.js";

const run: ConversationRunSummary = { runId: "foreground", conversationId: "chat", userMessageId: "user", assistantMessageId: "response",
  requestedByDeviceId: "phone", harnessKind: "hermes", state: "running", startedAt: "2026-10-03T12:00:00.000Z",
  finishedAt: null, errorCode: null, errorMessage: null };
const receipt: CanonicalConversationMessage = { messageId: "hermes-completion:receipt", conversationId: "chat", messageOrdinal: "3", role: "assistant",
  authorDeviceId: null, commandId: null, runId: null, status: "final", text: "Done", finishReason: "stop", createdAt: "2026-10-03T12:01:00.000Z",
  finalizedAt: "2026-10-03T12:01:00.000Z", parts: [] };
const input = { conversationId: "chat", runs: [run], completionMessages: [receipt], gate: { runId: "foreground" } };

it("projects independent foreground state, held gate and delivered receipt without mutating authority", () => {
  const original = structuredClone(input);
  const projection = projectTaskVoiceStatus(input);
  expect(projection.tasks).toEqual([
    { kind: "run", taskId: "foreground", conversationId: "chat", state: "running", startedAt: run.startedAt, finishedAt: null },
    { kind: "completion_receipt", taskId: receipt.messageId, conversationId: "chat", state: "delivered", messageId: receipt.messageId, receivedAt: receipt.finalizedAt },
  ]);
  expect(projection.gate).toEqual({ state: "held", runId: "foreground" });
  expect(input).toEqual(original);
});

it("filters foreign conversations, ordinary prose, nonfinal receipts and duplicate rows", () => {
  const result = projectTaskVoiceStatus({ ...input, runs: [run, run, { ...run, runId: "foreign", conversationId: "other" }],
    completionMessages: [receipt, receipt, { ...receipt, messageId: "ordinary" }, { ...receipt, conversationId: "other" },
      { ...receipt, messageId: "hermes-completion:queued", status: "queued" }, { ...receipt, messageId: "hermes-completion:foreground", runId: "foreground" }] });
  expect(result.tasks).toHaveLength(2);
});

it("preserves canonical terminal outcomes without interpreting prose as task success", () => {
  for (const state of ["queued", "running", "cancelling", "cancelled", "complete", "error", "interrupted"] as const) {
    expect(projectTaskVoiceStatus({ ...input, runs: [{ ...run, state }] }).tasks[0]?.state).toBe(state);
  }
});

it("keeps unloaded gate and unsupported or absent voice evidence explicit", () => {
  expect(projectTaskVoiceStatus({ ...input, gate: undefined }).gate).toEqual({ state: "unknown", runId: null });
  expect(projectTaskVoiceStatus({ ...input, gate: null }).gate).toEqual({ state: "idle", runId: null });
  expect(projectTaskVoiceStatus(input).voice).toEqual({ source: "unknown", evidence: "absent", support: "unknown", connection: "unknown", state: "unknown", wake: "unknown" });
  expect(projectTaskVoiceStatus({ ...input, voice: { supported: false } }).voice).toEqual({ source: "unknown", evidence: "caller_supplied", support: "unsupported", connection: "unknown", state: "unsupported", wake: "unsupported" });
});

it("projects explicit connected voice status and hides stale status after disconnect", () => {
  const voice = { source: "hermes", supported: true, gatewayConnected: true, voiceState: "recording", wakeState: "listening" } as const;
  expect(projectTaskVoiceStatus({ ...input, voice }).voice).toEqual({ source: "hermes", evidence: "caller_supplied", support: "supported", connection: "connected", state: "recording", wake: "listening" });
  expect(projectTaskVoiceStatus({ ...input, voice: { ...voice, gatewayConnected: false } }).voice).toEqual({ source: "hermes", evidence: "caller_supplied", support: "supported", connection: "disconnected", state: "unknown", wake: "unknown" });
  expect(projectTaskVoiceStatus({ ...input, voice: { voiceState: "recording" } }).voice.state).toBe("unknown");
});

it("distinguishes Assistant speech evidence from Hermes and does not infer provenance", () => {
  expect(projectTaskVoiceStatus({ ...input, voice: { source: "assistant_speech", supported: true, gatewayConnected: true, voiceState: "processing" } }).voice)
    .toMatchObject({ source: "assistant_speech", evidence: "caller_supplied", state: "processing" });
  expect(projectTaskVoiceStatus({ ...input, voice: { supported: true, gatewayConnected: true, voiceState: "recording" } }).voice)
    .toMatchObject({ source: "unknown", state: "unknown" });
});
