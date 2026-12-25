import { describe, expect, it, vi } from "vitest";
import type { HarnessAdapter, HarnessEvent } from "@assistant/adapters";
import {
  ConversationWorkspaceRepositoryError,
  InMemoryExecutorStore,
} from "@assistant/core/conversation";
import { ConversationHostService } from "../src/conversationHostService.js";
import { DesktopConversationWorkspaceController } from "../src/desktopConversationWorkspaceController.js";

import { chatRow, hostService, loggedPrompt, askedApproval, turnLog, admittedTurn } from "./support/turnLog.js";
function createHarness() {
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const decisions: Array<{ requestId: string; decision: Parameters<HarnessAdapter["respondToPermission"]>[1] }> = [];
  const sessions = new Set<string>();
  const harness = {
    metadata: {
      id: "hermes-controller-test",
      name: "Hermes controller test",
      version: "1",
      hosting: "desktop",
      capabilities: {
        sessions: true,
        sessionLoad: true,
        streaming: true,
        cancellation: true,
        permissions: true,
        toolBroker: true,
        crashRecovery: true,
      },
    },
    doctor: async () => ({ ready: true, installed: true, message: "ready", missingSetup: [] }),
    diagnostics: async () => ({ healthy: true, running: true, recoverable: true, details: {} }),
    async *install(): AsyncIterable<HarnessEvent> {},
    start: async () => undefined,
    recover: async () => undefined,
    configureToolBroker: async () => undefined,
    listSessions: async () => [...sessions].map((sessionId) => ({ sessionId })),
    createSession: async () => {
      const sessionId = `session-${sessions.size + 1}`;
      sessions.add(sessionId);
      return sessionId;
    },
    loadSession: async (sessionId: string) => ({ sessionId }),
    async *prompt(
      sessionId: string,
      input: { text: string; requestId: string },
    ): AsyncIterable<HarnessEvent> {
      prompts.push({ sessionId, text: input.text });
      yield {
        kind: "complete",
        sessionId,
        requestId: input.requestId,
        text: `reply:${input.text}`,
      };
    },
    cancel: async () => undefined,
    respondToPermission: async (requestId: string, decision: Parameters<HarnessAdapter["respondToPermission"]>[1]) => {
      decisions.push({ requestId, decision });
    },
    stop: async () => undefined,
  } as unknown as HarnessAdapter;
  return { harness, prompts, decisions };
}

describe("DesktopConversationWorkspaceController", () => {
  it("shows and applies a canonical Hermes approval through the host service", async () => {
    const repository = new InMemoryExecutorStore();
    const { harness, decisions } = createHarness();
    const service = hostService({ repository, harness, hostDeviceId: "desktop-1" });
    await service.initialize();
    const controller = new DesktopConversationWorkspaceController({
      hostDeviceId: "desktop-1", readLog: turnLog(service).readLog, service,
    });
    await controller.initialize();
    const { conversationId } = await chatRow(controller, service, "Approval chat");
    await admittedTurn(turnLog(service), repository, {
      commandId: "prompt-approval", subjectDigest: "a".repeat(64), conversationId,
      senderDeviceId: "desktop-1", userMessageId: "user-approval",
      assistantMessageId: "assistant-approval", runId: "run-approval",
      text: "Use the computer", harnessKind: "hermes", createdAtMs: 2_000,
    });
    await repository.startRun({
      conversationId, runId: "run-approval", adapterId: "hermes-test",
      harnessSessionId: "session-approval", startedAtMs: 3_000,
    }).then(run => turnLog(service).execution.recordRunState!(run, "running", "epoch", null));
    await askedApproval(service, {
      permissionRequestId: "permission-approval", conversationId,
      runId: "run-approval", toolCallId: "tool-approval",
      approvalSubjectDigest: "b".repeat(64), title: "Computer control",
      description: "Allow Hermes to scroll on this device?",
    });
    await controller.refresh();
    expect(controller.getSnapshot().projections[conversationId]?.approvals).toMatchObject([
      { permissionRequestId: "permission-approval", status: "pending" },
    ]);

    await controller.decideApproval("permission-approval", "deny_once");
    expect(decisions).toEqual([{
      requestId: "permission-approval",
      decision: { outcome: "selected", optionId: "deny_once" },
    }]);
    expect(controller.getSnapshot().projections[conversationId]?.approvals).toMatchObject([
      { permissionRequestId: "permission-approval", status: "applied" },
    ]);
  });

  it("clears a draft only when the host has accepted exactly that text", async () => {
    const repository = new InMemoryExecutorStore();
    const { harness } = createHarness();
    const service = hostService({ repository, harness, hostDeviceId: "desktop-1" });
    await service.initialize();
    const controller = new DesktopConversationWorkspaceController({
      hostDeviceId: "desktop-1", readLog: turnLog(service).readLog, service,
    });
    await controller.initialize();
    const { conversationId } = await chatRow(controller, service, "Draft chat");
    const draft = () => controller.getSnapshot().drafts[conversationId];

    controller.setDraft(conversationId, "typed while the host restarts");
    service.beginAppMaintenance();
    await expect(controller.sendPrompt("typed while the host restarts", conversationId)).rejects.toThrow("restarting");
    expect(draft()).toBe("typed while the host restarts");

    service.endAppMaintenance();
    // A prompt that did not come from the box (a suggestion, Ask again) leaves the typed draft alone.
    await controller.sendPrompt("a suggestion", conversationId);
    expect(draft()).toBe("typed while the host restarts");
    await service.waitForIdle();

    await controller.sendPrompt("typed while the host restarts", conversationId);
    expect(draft()).toBeUndefined();
    await service.waitForIdle();
  });

  it("renders live Hermes text, thinking, and tool updates on the host before finalization", async () => {
    const repository = new InMemoryExecutorStore();
    const { harness } = createHarness();
    let releaseCompletion = () => undefined;
    const completionGate = new Promise<void>((resolve) => { releaseCompletion = resolve; });
    harness.prompt = async function* (sessionId, input): AsyncIterable<HarnessEvent> {
      yield { kind: "thought", sessionId, requestId: input.requestId, text: "Checking context" };
      yield {
        kind: "tool", sessionId, requestId: input.requestId,
        payload: { toolCallId: "tool-1", toolId: "search", title: "Search", status: "running" },
      };
      yield { kind: "message", sessionId, requestId: input.requestId, text: "Live reply" };
      await completionGate;
      yield { kind: "complete", sessionId, requestId: input.requestId, text: "Live reply complete" };
    };
    let controller!: DesktopConversationWorkspaceController;
    const service = hostService({
      repository,
      harness,
      hostDeviceId: "desktop-1",
      onCommitted: async () => controller?.refresh(),
      onStream: (event) => controller?.applyStream(event),
    });
    await service.initialize();
    controller = new DesktopConversationWorkspaceController({
      hostDeviceId: "desktop-1", readLog: turnLog(service).readLog, service,
    });
    await controller.initialize();
    const conversation = await chatRow(controller, service, "Shared");
    // Reasoning is shown only for a profile whose owner turned thinking on.
    turnLog(service).execution.agentShowsThinking = async () => true;
    await controller.sendPrompt("Question", conversation.conversationId);

    await vi.waitFor(() => {
      const stream = controller.getSnapshot().projections[conversation.conversationId]?.streaming[0];
      expect(stream?.text).toBe("Live reply");
      expect(stream?.parts).toMatchObject([
        { kind: "reasoning", text: "Checking context" },
        { kind: "tool", toolCallId: "tool-1", toolStatus: "running" },
        { kind: "text", text: "Live reply" },
      ]);
    });
    releaseCompletion();
    await service.waitForIdle();
    await controller.refresh();
    expect(controller.getSnapshot().projections[conversation.conversationId]?.messages.at(-1)?.text)
      .toBe("Live reply complete");
    expect(controller.getSnapshot().projections[conversation.conversationId]?.streaming).toEqual([]);
  });

  it("stops showing a live reply when its run ends without a commit that refreshes the log", async () => {
    const repository = new InMemoryExecutorStore();
    const { harness } = createHarness();
    harness.prompt = async function* (sessionId, input): AsyncIterable<HarnessEvent> {
      yield { kind: "message", sessionId, requestId: input.requestId, text: "Partial reply" };
      throw new Error("the harness stopped");
    };
    let controller!: DesktopConversationWorkspaceController;
    const service = hostService({
      repository,
      harness,
      hostDeviceId: "desktop-1",
      onStream: (event) => controller?.applyStream(event),
      onRunSettled: (run) => controller?.endRun(run.runId),
    });
    await service.initialize();
    controller = new DesktopConversationWorkspaceController({
      hostDeviceId: "desktop-1", readLog: turnLog(service).readLog, service,
    });
    await controller.initialize();
    const conversation = await chatRow(controller, service, "Shared");
    const streamed = vi.fn();
    controller.subscribe(() => {
      if (controller.getSnapshot().projections[conversation.conversationId]?.streaming.length) streamed();
    });
    await controller.sendPrompt("Question", conversation.conversationId);
    await service.waitForIdle();
    expect(streamed).toHaveBeenCalled();
    expect(controller.getSnapshot().projections[conversation.conversationId]?.streaming).toEqual([]);
  });

  it("uses the canonical host repository while keeping conversation histories isolated", async () => {
    const repository = new InMemoryExecutorStore();
    const { harness, prompts } = createHarness();
    const service = hostService({
      repository,
      harness,
      hostDeviceId: "desktop-1",
    });
    await service.initialize();
    const controller = new DesktopConversationWorkspaceController({
      hostDeviceId: "desktop-1",
      readLog: turnLog(service).readLog,
      service,
      now: () => new Date("2026-07-26T12:00:00.000Z"),
    });
    await controller.initialize();

    const first = await chatRow(controller, service, "First");
    const second = await chatRow(controller, service, "Second");
    await controller.sendPrompt("alpha", first.conversationId);
    await controller.sendPrompt("beta", second.conversationId);
    await service.waitForIdle();
    await controller.refresh();

    const snapshot = controller.getSnapshot();
    expect(snapshot.projections[first.conversationId]?.messages.map((message) => message.text))
      .toEqual(["alpha", "reply:alpha"]);
    expect(snapshot.projections[second.conversationId]?.messages.map((message) => message.text))
      .toEqual(["beta", "reply:beta"]);
    expect(prompts).toEqual([
      { sessionId: "session-1", text: "alpha" },
      { sessionId: "session-2", text: "beta" },
    ]);
  });

  it("regenerates a failed response in its place, and only the newest one", async () => {
    const { harness, prompts } = createHarness();
    const answer = harness.prompt.bind(harness);
    let failing = true;
    harness.prompt = async function* (sessionId, input) {
      if (failing) throw new Error("Hermes stopped");
      yield* answer(sessionId, input);
    };
    const service = hostService({ repository: new InMemoryExecutorStore(), harness, hostDeviceId: "desktop-1" });
    await service.initialize();
    const controller = new DesktopConversationWorkspaceController({
      hostDeviceId: "desktop-1", readLog: turnLog(service).readLog, service,
    });
    await controller.initialize();
    const { conversationId } = await chatRow(controller, service, "Chat");
    const texts = () => controller.getSnapshot().projections[conversationId]?.messages.map((message) => message.text);
    await controller.sendPrompt("alpha", conversationId);
    await service.waitForIdle();
    await controller.refresh();
    const failed = controller.getSnapshot().projections[conversationId]!.runs.at(-1)!;
    expect(failed.state).toBe("error");

    // A prompt that is not recorded leaves the failed exchange where it is.
    const submit = vi.spyOn(service, "submitLocalTurn").mockRejectedValueOnce(new Error("offline"));
    await expect(controller.retryPrompt(failed.userMessageId, conversationId)).rejects.toThrow("offline");
    await controller.refresh();
    expect(texts()).toHaveLength(2);
    submit.mockRestore();

    failing = false;
    await controller.retryPrompt(failed.userMessageId, conversationId);
    await service.waitForIdle();
    await controller.refresh();
    expect(texts()).toEqual(["alpha", "reply:alpha"]);
    expect(prompts).toHaveLength(1);
    await expect(controller.retryPrompt(failed.userMessageId, conversationId)).rejects.toThrow("latest failed response");
  });

  it("preserves a device-local draft when switching between shared conversations", async () => {
    const repository = new InMemoryExecutorStore();
    const { harness } = createHarness();
    const service = hostService({
      repository,
      harness,
      hostDeviceId: "desktop-1",
    });
    await service.initialize();
    const ids = ["conversation-1", "create-1", "conversation-2", "create-2"];
    const controller = new DesktopConversationWorkspaceController({
      hostDeviceId: "desktop-1",
      readLog: turnLog(service).readLog,
      service,
      createId: () => ids.shift()!,
    });
    await controller.initialize();
    const first = await chatRow(controller, service, "First");
    const second = await chatRow(controller, service, "Second");

    controller.setDraft(first.conversationId, "draft one");
    controller.setDraft(second.conversationId, "draft two");
    await controller.selectConversation(first.conversationId);
    expect(controller.getSnapshot().drafts[first.conversationId]).toBe("draft one");
    await controller.selectConversation(second.conversationId);
    expect(controller.getSnapshot().drafts[second.conversationId]).toBe("draft two");
    controller.flushDrafts();
  });

  it("restores unsent drafts after relaunch and removes only the accepted draft", async () => {
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => saved.set(key, value),
    });
    const { harness } = createHarness();
    const service = hostService({ repository: new InMemoryExecutorStore(), harness, hostDeviceId: "desktop-1" });
    try {
      await service.initialize();
      const launch = async () => {
        const controller = new DesktopConversationWorkspaceController({
          hostDeviceId: "desktop-1", readLog: turnLog(service).readLog, service,
        });
        await controller.initialize();
        return controller;
      };
      const controller = await launch();
      const first = await chatRow(controller, service, "First");
      const second = await chatRow(controller, service, "Second");
      controller.setDraft(first.conversationId, " first draft ");
      controller.setDraft(second.conversationId, "second draft");
      expect(saved.size).toBe(0);
      await vi.waitFor(() => expect(saved.size).toBe(1));

      const relaunched = await launch();
      expect(relaunched.getSnapshot().drafts).toEqual({
        [first.conversationId]: " first draft ",
        [second.conversationId]: "second draft",
      });
      await relaunched.sendPrompt("first draft", first.conversationId);
      expect((await launch()).getSnapshot().drafts).toEqual({
        [second.conversationId]: "second draft",
      });
    } finally {
      vi.unstubAllGlobals();
      await service.dispose();
    }
  });

});
