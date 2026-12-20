// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { InMemoryExecutorStore } from "@assistant/core/conversation";
import { ConversationHostService, type ConversationStreamProjection } from "../src/conversationHostService.js";

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: native.listen }));
import { TauriHermesHarnessAdapter, type NativeHarnessEvent } from "../src/tauriBridge.js";

import { hostService, loggedPrompt, turnLog, history as readThread } from "./support/turnLog.js";
afterEach(() => {
  vi.restoreAllMocks();
  native.invoke.mockReset();
  native.listen.mockReset();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

it.each([
  { protocol: "acp", decision: "deny_once" }, { protocol: "acp", decision: "allow_once" },
  { protocol: "gateway", decision: "deny_once" }, { protocol: "gateway", decision: "allow_once" },
] as const)("projects $protocol $decision without a synthetic second tool and preserves the permission decision", async ({ protocol, decision }) => {
  const deliveryId = "d".repeat(64);
  const runId = protocol === "gateway" ? `bot:${deliveryId}` : "run";
  const permissionId = protocol === "gateway" ? `hermes-native-work-v1:${deliveryId}:srq-0123456789ab` : "run:0";
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  let listener!: (event: { payload: NativeHarnessEvent }) => void;
  native.listen.mockImplementation(async (_name, callback) => { listener = callback; return vi.fn(); });
  let decided!: () => void;
  const decisionApplied = new Promise<void>((resolve) => { decided = resolve; });
  const resultText = decision === "deny_once" ? "Edit approval denied; file was not modified." : "File written.";
  native.invoke.mockImplementation(async (command, args) => {
    if (command === "assistant_desktop_harness_create_session") return "native-session";
    if (command === "assistant_desktop_harness_respond_permission") { decided(); return; }
    if (command === "assistant_desktop_hermes_management_request") {
      if (args.body.operation === "answer") decided();
      return { deliveryId, status: args.body.operation === "answer" ? "answered" : "active", resolved: true, acknowledged: true };
    }
    if (command !== "assistant_desktop_harness_prompt") return;
    const emit = (kind: string, payload: unknown) => listener({ payload: {
      requestId: args.requestId, sessionId: args.sessionId, kind, payload,
    } });
    emit("tool_call", { sessionUpdate: "tool_call", toolCallId: "tc-real", title: "write_file: fixture.txt", status: "in_progress" });
    emit("permission_request", { id: protocol === "gateway" ? permissionId : 0, params: { sessionId: args.sessionId, ...(protocol === "gateway" ? { nativeWorkDeliveryId: deliveryId } : {}), toolCall: {
      toolCallId: "edit-approval-1", kind: "edit", title: "Approve edit: fixture.txt",
      rawInput: { tool: "write_file", arguments: { path: "fixture.txt" } },
    }, options: [{ optionId: decision, kind: decision, name: decision }] } });
    await decisionApplied;
    // Hermes closes its permission bubble separately from completing the real tool.
    emit("tool_call_update", { sessionUpdate: "tool_call_update", toolCallId: "edit-approval-1", status: decision === "deny_once" ? "failed" : "completed" });
    emit("tool_call_update", { sessionUpdate: "tool_call_update", toolCallId: "tc-real", status: decision === "deny_once" ? "failed" : "completed", content: [
      { type: "content", content: { type: "text", text: resultText } },
    ] });
    return "Done";
  });
  const harness = new TauriHermesHarnessAdapter(() => "qwen3.5:0.8b");
  const repository = new InMemoryExecutorStore();
  const projections: ConversationStreamProjection[] = [];
  const service = hostService({ repository, harness, hostDeviceId: "desktop-1", onStream: async (event) => {
    projections.push(event);
    if (event.kind !== "permission") return;
    const approval = event.payload as { permissionRequestId: string; approvalSubjectDigest: string };
    await service.decideApproval({
      commandId: "decision", subjectDigest: "c".repeat(64), conversationId: "chat", runId,
      permissionRequestId: approval.permissionRequestId, approvalSubjectDigest: approval.approvalSubjectDigest,
      senderDeviceId: "desktop-1", decision, decidedAtMs: 3_000,
    }, { outcome: "selected", optionId: decision });
  } });
  await service.initialize();
  await loggedPrompt(service, { commandId: "prompt", subjectDigest: "b".repeat(64), conversationId: "chat",
    senderDeviceId: "desktop-1", userMessageId: "user", assistantMessageId: "assistant", runId,
    text: "Fixture", harnessKind: "hermes", createdAtMs: 2_000,
  });
  await service.waitForIdle();
  const history = readThread(service, "chat");
  const parts = history.messages.at(-1)?.parts.filter((part) => part.kind === "tool");
  expect(parts).toHaveLength(1);
  expect(parts?.[0]).toMatchObject({ toolCallId: "tc-real", title: "write_file: fixture.txt",
    toolStatus: decision === "deny_once" ? "failed" : "succeeded", resultText,
  });
  const approvals = turnLog(service).approvalWrites;
  expect(approvals.at(-1)).toMatchObject({ permissionRequestId: permissionId, toolCallId: "edit-approval-1", status: "applied" });
  expect(approvals.at(-2)).toMatchObject({ status: decision === "deny_once" ? "denied_once" : "allowed_once" });
  expect(projections.filter((event) => event.kind === "tool")).toHaveLength(2);
  if (protocol === "gateway") {
    expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_hermes_management_request", {
      method: "POST", path: "/assistant/native/work", profile: null, idempotencyKey: null,
      body: { version: 1, operation: "answer", deliveryId, nativeRequestId: "srq-0123456789ab",
        result: { choice: decision === "allow_once" ? "once" : "deny" } },
    });
  } else {
    expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_harness_respond_permission", {
      requestId: 0, promptRequestId: "run", decision: { outcome: "selected", optionId: decision },
    });
  }
});


it("keeps a background native approval visible when its delivery acknowledgement fails", async () => {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  let receive!: (event: { payload: NativeHarnessEvent }) => void;
  native.listen.mockImplementation(async (_name, callback) => { receive = callback; return vi.fn(); });
  native.invoke.mockRejectedValue(new Error("Native host temporarily unavailable"));
  const deliveryId = "e".repeat(64);
  const requestId = `bot:${deliveryId}`;
  const permissionRequestId = `hermes-native-work-v1:${deliveryId}:srq-0123456789ab`;
  const listener = vi.fn();
  const adapter = new TauriHermesHarnessAdapter(() => undefined);
  const unsubscribe = await adapter.subscribeBackgroundTurns(listener);
  receive({ payload: { kind: "background_turn", requestId, sessionId: "work-session", payload: {
    turn: { version: 1, role: "worker", phase: "started", deliveryId, requestId, sessionId: "work-session",
      sourceSessionId: "companion:relationship", sourceConversationId: "chat", sourceRunId: "original-run", brief: "Authorized work" },
    kind: "permission_request", event: { id: permissionRequestId, params: { nativeWorkDeliveryId: deliveryId,
      toolCall: { title: "computer_use", rawInput: { command: "click verification button" } },
      options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" },
        { optionId: "deny_once", kind: "deny_once", name: "Deny" }] } },
  } } });
  await vi.waitFor(() => expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    deliveryId, event: expect.objectContaining({ kind: "permission", permissionRequestId }),
  })));
  // Delivery is observation only: no decision or execution retry was submitted.
  expect(native.invoke.mock.calls.map(([, args]) => args.body.operation)).toEqual(["received"]);
  unsubscribe();
});
