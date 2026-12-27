import type { DecideApprovalInput } from "@assistant/core/conversation";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { describe, expect, it, vi } from "vitest";
import preservedFabricCatalog from "./fixtures/hermes-0.21.5-preserved-fabric-catalog-update.json";
import type {
  HarnessAdapter, HarnessCompletion,
  HarnessDiagnostics,
  HarnessEvent,
  HarnessSession,
  HarnessStatus,
  PermissionDecision,
  SessionId,
  SessionOptions,
  ToolBrokerConfiguration,
} from "@assistant/adapters";
import { CompanionGatewayUnavailableError, HarnessOutcomeUnknownError, HarnessNativeHumanOutcomeError } from "@assistant/adapters";
import { InMemoryConversationWorkspaceClientStore, InMemoryExecutorStore, conversationWorkspaceValueDigest, createDeviceSigningIdentity, taskThreadId, type NativeReplicaRequest, DEFAULT_AGENT_ID } from "@assistant/core/conversation";
import { createDesktopHistoryReplication } from "../src/replicatedHistory/desktopHistoryReplication.js";
import { ConversationHostService, conversationStreamDelta } from "../src/conversationHostService.js";
import { ModelRouteUnavailableError } from "../src/settings/applyModelRoute.js";

import { hostService, loggedPrompt, TurnLog, turnLog, admittedTurn, history as readThread } from "./support/turnLog.js";
class FakeHarness implements HarnessAdapter {
  readonly metadata = {
    id: "hermes-test",
    name: "Hermes Test",
    version: "1",
    hosting: "desktop" as const,
    capabilities: {
      sessions: true,
      sessionLoad: true,
      streaming: true,
      cancellation: true,
      permissions: true,
      toolBroker: true,
      crashRecovery: true,
    },
  };
  readonly sessions = new Set<string>();
  readonly createdSessionOptions: SessionOptions[] = [];
  readonly loadedSessionOptions: Array<{ sessionId: string; cwd?: string }> = [];
  readonly prompts: Array<{ sessionId: string; requestId: string; text: string }> = [];
  readonly cancelled: string[] = [];
  readonly decisions: Array<{ requestId: string; decision: PermissionDecision }> = [];
  running = false;
  screenCapture?: { captureId: string; dataUrl: string };

  doctor(): Promise<HarnessStatus> {
    return Promise.resolve({ ready: true, installed: true, message: "ready", missingSetup: [] });
  }

  diagnostics(): Promise<HarnessDiagnostics> {
    return Promise.resolve({ healthy: true, running: this.running, recoverable: true, details: {} });
  }

  async *install(_signal: AbortSignal): AsyncIterable<HarnessEvent> {
    yield { kind: "install", step: "done", status: "success", message: "installed" };
  }

  start(): Promise<void> {
    this.running = true;
    return Promise.resolve();
  }

  recover(): Promise<void> {
    this.running = true;
    return Promise.resolve();
  }

  configureToolBroker(_configuration: ToolBrokerConfiguration): Promise<void> {
    return Promise.resolve();
  }

  listSessions(): Promise<HarnessSession[]> {
    return Promise.resolve([...this.sessions].map((sessionId) => ({ sessionId })));
  }

  createSession(options: SessionOptions): Promise<SessionId> {
    this.createdSessionOptions.push(options);
    const sessionId = `harness-${this.sessions.size + 1}`;
    this.sessions.add(sessionId);
    return Promise.resolve(sessionId);
  }

  loadSession(sessionId: SessionId, options?: Pick<SessionOptions, "cwd">): Promise<HarnessSession> {
    this.loadedSessionOptions.push({ sessionId, cwd: options?.cwd });
    if (!this.sessions.has(sessionId)) {
      return Promise.reject(
        new Error("missing session /Users/private/agent.json token=super-secret"),
      );
    }
    return Promise.resolve({ sessionId });
  }

  async *prompt(
    sessionId: SessionId,
    input: { text: string; requestId: string },
    signal: AbortSignal,
  ): AsyncIterable<HarnessEvent> {
    this.prompts.push({ sessionId, requestId: input.requestId, text: input.text });
    if (signal.aborted) throw new DOMException("cancelled", "AbortError");
    if (this.screenCapture) yield {
      kind: "screen",
      requestId: input.requestId,
      sessionId,
      ...this.screenCapture,
    };
    yield {
      kind: "message",
      requestId: input.requestId,
      sessionId,
      text: `reply:${input.text}`,
    };
    yield {
      kind: "complete",
      requestId: input.requestId,
      sessionId,
      text: `reply:${input.text}`,
    };
  }

  cancel(requestId: string): Promise<void> {
    this.cancelled.push(requestId);
    return Promise.resolve();
  }

  respondToPermission(requestId: string, decision: PermissionDecision): Promise<void> {
    this.decisions.push({ requestId, decision });
    return Promise.resolve();
  }

  stop(): Promise<void> {
    this.running = false;
    return Promise.resolve();
  }
}

class PermissionHarness extends FakeHarness {
  constructor(
    private readonly command = "computer_use: scroll down x1",
    private readonly description = "Raw computer tool description must-not-persist",
    private readonly scopes: readonly ("allow_session" | "allow_always")[] = [],
  ) { super(); }
  private resolvePermission!: () => void;
  readonly permissionRequested = new Promise<void>((resolve) => {
    this.resolvePermission = resolve;
  });
  private resolveDecision!: () => void;
  private readonly decisionApplied = new Promise<void>((resolve) => {
    this.resolveDecision = resolve;
  });

  override async *prompt(
    sessionId: SessionId,
    input: { text: string; requestId: string },
    _signal: AbortSignal,
  ): AsyncIterable<HarnessEvent> {
    this.prompts.push({ sessionId, requestId: input.requestId, text: input.text });
    this.resolvePermission();
    yield {
      kind: "permission",
      requestId: input.requestId,
      sessionId,
      permissionRequestId: "permission-1",
      payload: {
        jsonrpc: "2.0",
        id: 21,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: {
            toolCallId: "tool-call-1",
            title: `${this.description}: ${this.command}`,
            rawInput: {
              command: this.command,
              description: this.description,
            },
          },
          options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" },
            ...this.scopes.map(optionId => ({ optionId, kind: "allow_always", name: optionId }))],
        },
      },
    };
    await this.decisionApplied;
    yield {
      kind: "complete",
      requestId: input.requestId,
      sessionId,
      text: "approved",
    };
  }

  override respondToPermission(requestId: string, decision: PermissionDecision): Promise<void> {
    this.decisions.push({ requestId, decision });
    this.resolveDecision();
    return Promise.resolve();
  }
}

class CaptureReceiptHarness extends FakeHarness {
  constructor(private readonly receipt: string) { super(); }
  override async *prompt(sessionId: SessionId, input: { text: string; requestId: string }): AsyncIterable<HarnessEvent> {
    yield { kind: "tool", sessionId, requestId: input.requestId, payload: {
      sessionUpdate: "tool_call", toolCallId: "capture-1", title: "computer_use",
      rawInput: { action: "capture", app: "TextEdit" }, status: "in_progress",
    } };
    yield { kind: "tool", sessionId, requestId: input.requestId, payload: {
      sessionUpdate: "tool_call_update", toolCallId: "capture-1", status: "completed",
      content: [{ type: "content", content: { type: "text", text: this.receipt } }],
    } };
    yield { kind: "complete", sessionId, requestId: input.requestId, text: "Capture inspected" };
  }
}

class SummaryHarness extends FakeHarness {
  override async *prompt(
    sessionId: SessionId,
    input: { text: string; requestId: string },
    _signal: AbortSignal,
  ): AsyncIterable<HarnessEvent> {
    yield {
      kind: "session",
      requestId: input.requestId,
      sessionId,
      payload: {
        kind: "source",
        sourceId: "source-file",
        title: "Local secret",
        url: "file:///Users/private/secret.txt",
      },
    };
    yield {
      kind: "session",
      requestId: input.requestId,
      sessionId,
      payload: {
        kind: "source",
        sourceId: "source-script",
        title: "Script",
        url: "javascript:alert(1)",
      },
    };
    yield {
      kind: "tool",
      requestId: input.requestId,
      sessionId,
      payload: {
        toolCallId: "tool-call-1",
        toolId: "web.search",
        title: "Web search",
        status: "succeeded",
        summary: "Found a source.",
        providerId: "fabric-provider",
        fabricAuditId: "fabric-audit-1",
        arguments: { apiKey: "must-not-persist" },
        result: { raw: "must-not-persist" },
      },
    };
    yield {
      kind: "tool",
      requestId: input.requestId,
      sessionId,
      payload: {
        toolCallId: "delegated-child-1",
        toolId: "agent.delegate",
        title: "Delegated task",
        status: "running",
        message: "Delegated Hermes task is running",
        parentRunId: input.requestId,
        childRunId: "delegated-child-1",
        targetHarnessId: "hermes:desktop-b:default",
        rawChildOutput: "must-not-persist",
      },
    };
    yield {
      kind: "tool",
      requestId: input.requestId,
      sessionId,
      payload: {
        toolCallId: "delegated-child-1",
        toolId: "agent.delegate",
        title: "Delegated task",
        status: "completed",
        message: "Delegated Hermes task completed",
      },
    };
    yield {
      kind: "session",
      requestId: input.requestId,
      sessionId,
      payload: {
        kind: "source",
        sourceId: "source-1",
        title: "Example",
        url: "https://example.com/",
        snippet: "Safe citation.",
        responseBody: "must-not-persist",
      },
    };
    yield {
      kind: "complete",
      requestId: input.requestId,
      sessionId,
      text: "Done",
    };
  }
}

describe("ConversationHostService", () => {
  const prompt = (id: string, text = "hello") => ({ commandId: id, subjectDigest: "b".repeat(64), conversationId: "chat",
    senderDeviceId: "desktop-1", userMessageId: `user-${id}`, assistantMessageId: `reply-${id}`, runId: `run-${id}`,
    text, harnessKind: "hermes" as const, createdAtMs: 2000 });
  async function fencedService(execution: ConstructorParameters<typeof TurnLog>[0]) {
    const repository = new InMemoryExecutorStore(), harness = new FakeHarness();
    const log = new TurnLog(execution);
    const service = hostService({ repository, harness, hostDeviceId: "desktop-1", log });
    await service.initialize();
    const runs = async () => { const run = await repository.getRun("run-one"); return run ? [run] : []; };
    return { repository, harness, service, log, runs };
  }

  it.each([
    // Refused from the log: no run is ever created, so nothing holds the thread open.
    ["before the harness", "not_run_diverged", "ready", 1, []],
    ["with unknown ancestry", "incomplete", "ready", 0, []],
    ["while an ancestor is still running", "waiting_ancestor", "ready", 0, []],
    // Refused when the harness session is reserved: the committed run is closed.
    ["at the reservation", "ready", "not_run_diverged", 1, [{ state: "interrupted", errorCode: "not_run_diverged" }]],
  ] as const)("never prompts an agent for a run the replica refuses %s", async (_name, admission, reservation, diverged, expectedRuns) => {
    const recordDiverged = vi.fn(async () => {});
    const reserveSessionRun = vi.fn(async () => ({ decision: reservation }));
    const { harness, service, runs } = await fencedService({ readRunAdmission: async () => admission, recordDiverged, reserveSessionRun });
    await loggedPrompt(service, prompt("one"));
    await service.waitForIdle();
    expect(harness.prompts).toHaveLength(0);
    expect(recordDiverged).toHaveBeenCalledTimes(diverged);
    expect(await runs()).toMatchObject(expectedRuns);
    await service.dispose();
  });

  it("closes a committed run with a retryable error when the replica cannot answer the reservation", async () => {
    const { harness, service, runs } = await fencedService({ reserveSessionRun: async () => { throw new Error("store unavailable"); } });
    await loggedPrompt(service, prompt("one"));
    await service.waitForIdle();
    expect(harness.prompts).toHaveLength(0);
    expect(await runs()).toMatchObject([{ state: "interrupted", errorCode: "history_unavailable" }]);
    expect(readThread(service, "chat").messages.at(-1)).toMatchObject({
      role: "assistant", status: "error",
      parts: [{ kind: "error", code: "history_unavailable", retryable: true }],
    });
    await service.dispose();
  });

  it("leaves a run queued behind an ancestor that is still running at the reservation", async () => {
    const { harness, service, runs } = await fencedService({ reserveSessionRun: async () => ({ decision: "waiting_ancestor" }) });
    await loggedPrompt(service, prompt("one"));
    await service.waitForIdle();
    expect(harness.prompts).toHaveLength(0);
    expect(await runs()).toMatchObject([{ state: "queued" }]);
    await service.dispose();
  });

  it("a replica that cannot answer leaves the turn waiting in the log, not run", async () => {
    const { harness, service, runs } = await fencedService({ readRunAdmission: async () => { throw new Error("store unavailable"); } });
    await loggedPrompt(service, prompt("one"));
    await service.waitForIdle();
    expect(harness.prompts).toHaveLength(0);
    expect(await runs()).toEqual([]);
    await service.dispose();
  });

  it("records an unavailable model without prompting the previous model", async () => {
    const repository = new InMemoryExecutorStore(), harness = new FakeHarness();
    const unavailable = new ModelRouteUnavailableError();
    const service = hostService({
      repository, harness, hostDeviceId: "desktop-1",
      prepareRoute: async () => { throw unavailable; },
    });
    await service.initialize();
    try {
      await loggedPrompt(service, prompt("unavailable"));
      await service.waitForIdle();
      expect(harness.prompts).toHaveLength(0);
      expect(await repository.getRun("run-unavailable")).toMatchObject({
        state: "error", errorCode: "model_unavailable", errorMessage: unavailable.message,
      });
    } finally {
      await service.dispose();
    }
  });

  it.each([
    ["model_unavailable", "Hermes could not switch this profile to its configured model, so the message was not sent. Send it again. (Model setup was refused)"],
    ["companion_gateway_unavailable", "The Hermes Gateway for this profile is unavailable. The prompt did not reach the model."],
    ["empty_reply", "Hermes returned no response text or tool result."],
    ["harness_error", "The assistant could not complete this response."],
  ])("shows %s in the replicated reply as a retryable error even if approval cleanup fails", async (code, message) => {
    const repository = new InMemoryExecutorStore();
    const harness = new FakeHarness();
    const prepareRoute = code === "model_unavailable" ? async () => { throw new Error("Model setup was refused"); } : undefined;
    const log = new TurnLog({ closeApprovals: async (_conversationId, runId) => {
      if (runId) throw new Error("Approval cleanup failed");
    } });
    if (code === "companion_gateway_unavailable") {
      vi.spyOn(harness, "createSession").mockRejectedValue(new CompanionGatewayUnavailableError());
    } else if (code === "empty_reply") {
      vi.spyOn(harness, "prompt").mockImplementation(async function* (_sessionId, input) {
        yield { kind: "complete", requestId: input.requestId, sessionId: _sessionId, text: "" };
      });
    } else if (code === "harness_error") {
      vi.spyOn(repository, "startRun").mockRejectedValueOnce(new Error("Could not start the queued run"));
    }
    const service = hostService({ repository, harness, hostDeviceId: "desktop-1", log, prepareRoute });
    await service.initialize();
    try {
      const turn = prompt("failure-notice");
      await loggedPrompt(service, turn);
      await service.waitForIdle();
      expect(await repository.getRun(turn.runId)).toMatchObject({ state: "error", errorCode: code });
      expect(readThread(service, turn.conversationId).messages.at(-1)).toMatchObject({
        status: "error", text: "", parts: [{ kind: "error", code, message, retryable: true }],
      });
    } finally {
      await service.dispose();
    }
  });

  it("admits waiting replicated turns in order, closes overtaken ones and passes the unseen history", async () => {
    const turns = [prompt("overtaken", "first"), prompt("next", "second"), prompt("last", "third")];
    const diverged: string[] = [];
    let changed = () => {};
    let waiting = false;
    let epoch = "";
    const { harness, service, log } = await fencedService({
      readRunAdmission: async run => run.runId === "run-overtaken" ? "not_run_diverged" : "ready",
      reserveSessionRun: async run => run.runId === "run-next"
        ? { decision: "ready", branchContext: "> Phone: earlier" } : { decision: "ready" },
      recordDiverged: async (run, executorEpoch) => { epoch = executorEpoch; diverged.push(run.runId); },
      // Like the store: a turn stays pending until it is admitted or closed.
      pendingTurns: async () => {
        if (!waiting) return [];
        return turns.filter(turn => !diverged.includes(turn.runId) && !log.run(turn.userMessageId));
      },
      subscribe: listener => { changed = listener; return () => { changed = () => {}; }; },
    });
    waiting = true;
    changed();
    await service.waitForIdle();
    expect(diverged).toEqual(["run-overtaken"]);
    expect(epoch).toBe(service.workspaceMetadata!.hostEpoch);
    expect(harness.prompts.map(entry => entry.text)).toEqual(["> Phone: earlier\n\nsecond", "third"]);
    // A prompt typed here goes after anything already waiting.
    turns.push(prompt("queued", "fourth"));
    turns.push(prompt("typed", "fifth"));
    changed();
    await service.waitForIdle();
    expect(harness.prompts.map(entry => entry.text).slice(2)).toEqual(["fourth", "fifth"]);
    await service.dispose();
  });

  it("runs a turn for the main thread and takes a second turn from the log", async () => {
    const turns = [{ ...prompt("first", "from the phone"), conversationId: DEFAULT_AGENT_ID, senderDeviceId: "desktop-1" }];
    let changed = () => {};
    let taken = (_userMessageId: string): boolean => false;
    const { harness, service, log } = await fencedService({
      readRunAdmission: async () => "ready", reserveSessionRun: async () => ({ decision: "ready" }), recordDiverged: async () => {},
      pendingTurns: async () => turns.filter(turn => !taken(turn.userMessageId)),
      subscribe: listener => { changed = listener; return () => {}; },
    });
    taken = userMessageId => Boolean(log.run(userMessageId));
    changed();
    await service.waitForIdle();
    expect(harness.prompts.map(entry => entry.text)).toEqual(["from the phone"]);
    turns.push({ ...prompt("second", "while apart"), conversationId: DEFAULT_AGENT_ID, senderDeviceId: "desktop-1" });
    changed();
    await service.waitForIdle();
    expect(harness.prompts.map(entry => entry.text)).toEqual(["from the phone", "while apart"]);
    await service.dispose();
  });

  it("fences prompt admission before the durable commit, and releases it after maintenance", async () => {
    const repository = new InMemoryExecutorStore(), harness = new FakeHarness();
    const service = hostService({ repository, harness, hostDeviceId: "maintenance-host" });
    await service.initialize();
    const prompt = { commandId: "maintenance-prompt", subjectDigest: "b".repeat(64), conversationId: "maintenance-chat", senderDeviceId: "maintenance-host",
      userMessageId: "maintenance-user", assistantMessageId: "maintenance-reply", runId: "maintenance-run", text: "Hello", harnessKind: "hermes" as const, createdAtMs: Date.now() };
    const commit = repository.admitRun.bind(repository);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(repository, "admitRun").mockImplementation(async input => { await gate; return commit(input); });
    try {
      const submitted = loggedPrompt(service, prompt);
      await vi.waitFor(() => expect(repository.admitRun).toHaveBeenCalled());
      expect(() => service.beginAppMaintenance()).toThrow("working");
      release(); await submitted; await service.waitForIdle();
      service.beginAppMaintenance();
      await expect(service.submitLocalTurn("maintenance-chat", "blocked")).rejects.toThrow("restarting");
      expect(harness.prompts).toHaveLength(1);
      service.endAppMaintenance();
      await loggedPrompt(service, prompt); // Duplicate durable prompt is still idempotent.
      await service.waitForIdle();
      expect(harness.prompts).toHaveLength(1);
    } finally { release(); service.endAppMaintenance(); await service.dispose(); }
  });

  it.each(["accepted", "rejected", "native-accepted", "native-finished", "native-before-observation"])("keeps the live prompt attached until cancellation is %s by its harness", async (outcome) => {
    const repository = new InMemoryExecutorStore();
    const harness: HarnessAdapter = new FakeHarness();
    const native = outcome.startsWith("native-");
    const beforeObservation = outcome === "native-before-observation";
    let startCommitted!: () => void;
    let returnStart!: () => void;
    const committed = new Promise<void>(resolve => { startCommitted = resolve; });
    const startReply = new Promise<void>(resolve => { returnStart = resolve; });
    if (beforeObservation) {
      const startRun = repository.startRun.bind(repository);
      repository.startRun = async input => { const run = await startRun(input); startCommitted(); await startReply; return run; };
    }
    if (native) harness.createSession = async () => "companion:original-session";
    let signal!: AbortSignal;
    let promptStarted!: () => void;
    let finishPrompt!: () => void;
    let cancelStarted!: () => void;
    let acceptCancel!: () => void;
    let rejectCancel!: (error: Error) => void;
    const started = new Promise<void>(resolve => { promptStarted = resolve; });
    const held = new Promise<void>(resolve => { finishPrompt = resolve; });
    const stopping = new Promise<void>(resolve => { cancelStarted = resolve; });
    const acknowledgement = new Promise<void>((resolve, reject) => { acceptCancel = resolve; rejectCancel = reject; });
    harness.prompt = async function* (sessionId, input, currentSignal): AsyncIterable<HarnessEvent> {
      signal = currentSignal;
      signal.addEventListener("abort", finishPrompt, { once: true });
      promptStarted();
      await held;
      if (signal.aborted) throw native ? new HarnessOutcomeUnknownError() : new DOMException("cancelled", "AbortError");
      yield { kind: "complete", sessionId, requestId: input.requestId, text: "Actual owner finished.", ...(native ? {nativeHumanOutcome:true} : {}) };
    };
    let cancelContext: unknown;
    harness.cancel = async (_, context) => { cancelContext = context; cancelStarted(); await acknowledgement; if(native) return {nativeHumanOutcome:true}; };
    const service = hostService({ repository, harness, hostDeviceId: "desktop-1" });
    await service.initialize();
    await loggedPrompt(service, { commandId: "prompt-stop", subjectDigest: "b".repeat(64),
      conversationId: "stop-chat", senderDeviceId: "desktop-1", userMessageId: "stop-user",
      assistantMessageId: "stop-assistant", runId: "stop-run", text: "Hold this response.", harnessKind: "hermes", createdAtMs: 2000 });
    if (beforeObservation) await committed; else await started;
    await service.cancelRun({ commandId: "cancel-stop", subjectDigest: "c".repeat(64),
      conversationId: "stop-chat", senderDeviceId: "desktop-1", runId: "stop-run", cancelledAtMs: 3000 });
    const operation = service.abortRunAfterCancellationAck("stop-chat", "stop-run");
    // Attach rejection handling immediately; no unhandled test promise.
    const observed = operation.then(() => ({ error: null }), error => ({ error }));
    try {
      await stopping;
      if (!beforeObservation) expect(signal.aborted).toBe(false);
      expect((await repository.listRecoverableRuns())[0]?.state).toBe("cancelling");
      if (outcome === "accepted" || outcome === "native-accepted" || beforeObservation) {
        acceptCancel();
        expect((await observed).error).toBeNull();
        if (beforeObservation) { returnStart(); await started; }
        expect(signal.aborted).toBe(true);
        if(native) {
          if (!beforeObservation) expect(signal.reason).toBeInstanceOf(HarnessNativeHumanOutcomeError);
          expect(cancelContext).toEqual({conversationId:"stop-chat",sessionId:"companion:original-session"});
        }
      } else {
        rejectCancel(new Error("Native stop not confirmed"));
        expect((await observed).error).toMatchObject({ message: "Native stop not confirmed" });
        expect(signal.aborted).toBe(false);
        expect((await repository.listRecoverableRuns())[0]?.state).toBe("cancelling");
      }
    } finally {
      returnStart();
      acceptCancel();
      finishPrompt();
      await observed;
      await service.waitForIdle();
      const history = readThread(service, "stop-chat");
      expect(history.messages.at(-1)?.status).toBe(outcome === "native-finished" ? "final" : "cancelled");
      if(outcome === "native-finished") expect(history.messages.at(-1)?.text).toBe("Actual owner finished.");
      await service.dispose();
    }
  });

  it("persists the complete native MCP catalog under its actual tool-call identity", async () => {
    const repository = new InMemoryExecutorStore();
    const harness = new FakeHarness();
    harness.prompt = async function* (sessionId, input): AsyncIterable<HarnessEvent> {
      yield { kind: "tool", requestId: input.requestId, sessionId,
        payload: { sessionUpdate: "tool_call", toolCallId: preservedFabricCatalog.toolCallId,
          title: "mcp__fabric__fabric_search_tools: add_proof" } };
      yield { kind: "tool", requestId: input.requestId, sessionId, payload: preservedFabricCatalog };
      yield { kind: "complete", requestId: input.requestId, sessionId, text: "Catalog read." };
    };
    const service = hostService({ repository, harness, hostDeviceId: "desktop-1", onStream: vi.fn() });
    await service.initialize();
    await loggedPrompt(service, { commandId: "catalog-prompt", subjectDigest: "b".repeat(64),
      conversationId: "catalog-chat", senderDeviceId: "desktop-1", userMessageId: "catalog-user",
      assistantMessageId: "catalog-assistant", runId: "catalog-run", text: "Search Fabric",
      harnessKind: "hermes", createdAtMs: 2_000 });
    await service.waitForIdle();
    const history = readThread(service, "catalog-chat");
    const tool = history.messages.at(-1)?.parts.find((part) => part.kind === "tool");
    expect(tool).toMatchObject({ toolCallId: preservedFabricCatalog.toolCallId,
      title: "mcp__fabric__fabric_search_tools: add_proof", toolStatus: "succeeded",
      resultText: preservedFabricCatalog.content[0].content.text });
    expect(JSON.stringify(history)).toContain("080df53e2ae342b6906abc16d55c7a97b9869db29e8f4792b805c019ca4b80df");
  });

  it("keeps tool identity and the text before and after the call in live and saved history", async () => {
    const repository = new InMemoryExecutorStore();
    const harness = new FakeHarness();
    harness.prompt = async function* (sessionId, input): AsyncIterable<HarnessEvent> {
      yield { kind: "message", requestId: input.requestId, sessionId, text: "Checking. " };
      yield {
        kind: "tool", requestId: input.requestId, sessionId,
        payload: { sessionUpdate: "tool_call", toolCallId: "pwd-call", title: "Run pwd" },
      };
      yield {
        kind: "tool", requestId: input.requestId, sessionId,
        payload: {
          sessionUpdate: "tool_call_update", toolCallId: "pwd-call", status: "completed",
          content: [
            { type: "content", content: { type: "text", text: "/workspace/project" } },
            { type: "content", content: { type: "image", data: "must-not-persist", mimeType: "image/png" } },
          ],
          rawOutput: "must-not-persist",
        },
      };
      yield { kind: "message", requestId: input.requestId, sessionId, text: "Found it." };
      yield { kind: "complete", requestId: input.requestId, sessionId, text: "Checking. Found it." };
    };
    const streamed = vi.fn();
    const service = hostService({
      repository, harness, hostDeviceId: "desktop-1", onStream: streamed,
    });
    await service.initialize();
    await loggedPrompt(service, {
      commandId: "tool-title-prompt", subjectDigest: "b".repeat(64),
      conversationId: "tool-title-chat", senderDeviceId: "desktop-1",
      userMessageId: "tool-title-user", assistantMessageId: "tool-title-assistant",
      runId: "tool-title-run", text: "pwd", harnessKind: "hermes", createdAtMs: 2_000,
    });
    await service.waitForIdle();

    const toolEvents = streamed.mock.calls.map(([event]) => event)
      .filter((event) => event.kind === "tool");
    expect(toolEvents).toHaveLength(2);
    expect(toolEvents[0].part).toMatchObject({ title: "Run pwd", toolStatus: "running" });
    expect(toolEvents[1].part).toMatchObject({ title: "Run pwd", toolStatus: "succeeded", resultText: "/workspace/project" });
    const history = readThread(service, "tool-title-chat");
    const ordered = [
      { kind: "text", text: "Checking. " },
      { kind: "tool", title: "Run pwd", toolStatus: "succeeded", resultText: "/workspace/project" },
      { kind: "text", text: "Found it." },
    ];
    expect(history.messages.at(-1)?.parts).toMatchObject(ordered);
    const client = new InMemoryConversationWorkspaceClientStore();
    client.setConversations([{ ...history, messages: history.messages.filter(message => message.role === "user"), runs: [] }]);
    for (const [event] of streamed.mock.calls) {
      client.applyStreamDelta(conversationStreamDelta(event, new Date().toISOString()));
    }
    expect(client.viewSnapshot().projections["tool-title-chat"]?.streaming[0]?.parts).toMatchObject(ordered);
    expect(JSON.stringify(history)).not.toContain("must-not-persist");
  });

  it("replaces a streamed first attempt and repeated final with Hermes' settled reply, live and saved", async () => {
    const repository = new InMemoryExecutorStore();
    const harness = new FakeHarness();
    const first = "I don't have direct access to inspect your filesystem.";
    const settled = "I can try search_files if you give me a hint about where the profiles live.";
    harness.prompt = async function* (sessionId, input): AsyncIterable<HarnessEvent> {
      // What Hermes' ACP stream carries for a retried attempt: A, then B, then B again after a blank line.
      for (const text of [first, `

${settled}`, `

${settled}`]) yield { kind: "message", requestId: input.requestId, sessionId, text };
      yield { kind: "complete", requestId: input.requestId, sessionId, text: settled };
    };
    const streamed = vi.fn();
    const service = hostService({ repository, harness, hostDeviceId: "desktop-1", onStream: streamed });
    await service.initialize();
    await loggedPrompt(service, {
      commandId: "settled-prompt", subjectDigest: "b".repeat(64),
      conversationId: "settled-chat", senderDeviceId: "desktop-1",
      userMessageId: "settled-user", assistantMessageId: "settled-assistant",
      runId: "settled-run", text: "What tools?", harnessKind: "hermes", createdAtMs: 2_000,
    });
    await service.waitForIdle();

    const history = readThread(service, "settled-chat");
    const reply = history.messages.at(-1);
    expect(reply?.parts.filter(part => part.kind === "text").map(part => part.text)).toEqual([settled]);
    // A peer that rendered the live stream swaps it for the committed reply.
    const client = new InMemoryConversationWorkspaceClientStore();
    client.setConversations([{ ...history, messages: history.messages.filter(message => message.role === "user"), runs: [] }]);
    for (const [event] of streamed.mock.calls) client.applyStreamDelta(conversationStreamDelta(event, new Date().toISOString()));
    expect(JSON.stringify(client.viewSnapshot().projections["settled-chat"]?.streaming)).toContain(first);
    client.setConversations([history]);
    const view = client.viewSnapshot().projections["settled-chat"];
    expect(view?.streaming ?? []).toHaveLength(0);
    expect(JSON.stringify(view)).not.toContain(first);
    expect(view?.messages.at(-1)?.parts.filter(part => part.kind === "text").map(part => part.text)).toEqual([settled]);
  });

  it.each(["error", "cancelled"])("keeps completed tool text and images when the run ends with %s", async (endState) => {
    const repository = new InMemoryExecutorStore();
    const harness = new FakeHarness();
    harness.prompt = async function* (sessionId, input): AsyncIterable<HarnessEvent> {
      yield { kind: "tool", requestId: input.requestId, sessionId, payload: {
        sessionUpdate: "tool_call", toolCallId: "lookup-call", title: "Look up file",
      } };
      yield { kind: "tool", requestId: input.requestId, sessionId, payload: {
        sessionUpdate: "tool_call_update", toolCallId: "lookup-call", status: "completed",
        content: [{ type: "content", content: { type: "text", text: "Found notes.md" } }],
        resultImages: [{ assetId: "a".repeat(64), mimeType: "image/png", byteLength: 8 }],
      } };
      yield { kind: "tool", requestId: input.requestId, sessionId, payload: {
        sessionUpdate: "tool_call", toolCallId: "pending-call", title: "Next operation",
      } };
      if (endState === "cancelled") throw new DOMException("cancelled", "AbortError");
      throw new Error("harness stopped");
    };
    const onScreenFrame = vi.fn();
    const onStream = vi.fn();
    const service = hostService({ repository, harness, hostDeviceId: "desktop-1", onScreenFrame, onStream });
    await service.initialize();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await loggedPrompt(service, {
        commandId: "failed-tool-prompt", subjectDigest: "b".repeat(64),
        conversationId: "failed-tool-chat", senderDeviceId: "desktop-1",
        userMessageId: "failed-tool-user", assistantMessageId: "failed-tool-assistant",
        runId: "failed-tool-run", text: "Find notes", harnessKind: "hermes", createdAtMs: 2_000,
      });
      await service.waitForIdle();
    } finally {
      consoleError.mockRestore();
    }
    const history = readThread(service, "failed-tool-chat");
    expect(history.messages.at(-1)).toMatchObject({
      status: endState,
      parts: [
        { kind: "tool", toolCallId: "lookup-call", toolStatus: "succeeded", resultText: "Found notes.md",
          resultImages: [{ assetId: "a".repeat(64), mimeType: "image/png", byteLength: 8 }] },
        { kind: "tool", toolCallId: "pending-call", toolStatus: endState === "cancelled" ? "cancelled" : "failed" },
        ...(endState === "error" ? [{ kind: "error", code: "harness_error" }] : []),
      ],
    });
    expect(JSON.stringify(history)).not.toContain("cHJpdmF0ZQ==");
    expect(onScreenFrame).not.toHaveBeenCalled();
    expect(onStream.mock.calls.some(([delta]) => delta.part?.toolCallId === "lookup-call"
      && delta.part.resultImages?.length === 1)).toBe(true);
  });

  it.each([false, true])("shows the actual computer action and saves image references when available (%s)", async (persistImage) => {
    const repository = new InMemoryExecutorStore();
    const harness = new FakeHarness();
    harness.prompt = async function* (sessionId, input): AsyncIterable<HarnessEvent> {
      yield {
        kind: "tool", requestId: input.requestId, sessionId,
        payload: {
          sessionUpdate: "tool_call", toolCallId: "capture-call",
          title: "computer_use", rawInput: { action: "capture" },
        },
      };
      yield {
        kind: "tool", requestId: input.requestId, sessionId,
        payload: {
          sessionUpdate: "tool_call_update", toolCallId: "capture-call", status: "completed",
          content: [{ type: "content", content: { type: "text", text: "{'_multimodal': True, 'content': [{'type': 'text', 'text': \"capture mode=vision 3456x2234 app=screen window='Full screen (composited)'\"}, {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,cHJpdmF0ZQ=='}}]}" } }],
        },
      };
      if (persistImage) {
        yield { kind: "screen", requestId: input.requestId, sessionId,
          toolCallId: "unrelated-call", captureId: "wrong-capture", dataUrl: "data:image/png;base64,cHJpdmF0ZQ==",
          resultImage: { assetId: "b".repeat(64), mimeType: "image/png", byteLength: 8 } };
        yield { kind: "screen", requestId: input.requestId, sessionId,
          toolCallId: "capture-call", captureId: "capture", dataUrl: "data:image/png;base64,cHJpdmF0ZQ==",
          resultImage: { assetId: "a".repeat(64), mimeType: "image/png", byteLength: 8 } };
      }
      yield { kind: "complete", requestId: input.requestId, sessionId, text: "Done" };
    };
    const streamed = vi.fn();
    const service = hostService({
      repository, harness, hostDeviceId: "desktop-1", onStream: streamed,
    });
    await service.initialize();
    await loggedPrompt(service, {
      commandId: "capture-title-prompt", subjectDigest: "b".repeat(64),
      conversationId: "capture-title-chat", senderDeviceId: "desktop-1",
      userMessageId: "capture-title-user", assistantMessageId: "capture-title-assistant",
      runId: "capture-title-run", text: "scroll", harnessKind: "hermes", createdAtMs: 2_000,
    });
    await service.waitForIdle();

    const toolEvents = streamed.mock.calls.map(([event]) => event)
      .filter((event) => event.kind === "tool");
    expect(toolEvents).toHaveLength(persistImage ? 3 : 2);
    expect(toolEvents[0].part).toMatchObject({ title: "Computer · Capture screen", toolStatus: "running" });
    expect(toolEvents[1].part).toMatchObject({ title: "Computer · Capture screen", toolStatus: "succeeded" });
    const history = readThread(service, "capture-title-chat");
    expect(history.messages.at(-1)?.parts[0]).toMatchObject({
      kind: "tool", title: "Computer · Capture screen", toolStatus: "succeeded",
      resultText: "Captured Full screen (composited) · 3456 × 2234",
    });
    expect(JSON.stringify(history)).not.toContain("cHJpdmF0ZQ==");
    const tool = history.messages.at(-1)?.parts[0];
    if (tool?.kind !== "tool") throw new Error("Expected the persisted capture tool");
    expect(tool.resultImages).toEqual(persistImage ? [{ assetId: "a".repeat(64), mimeType: "image/png", byteLength: 8 }] : undefined);
  });

  it("projects computer-use frames locally without persisting or syncing image bytes", async () => {
    const repository = new InMemoryExecutorStore();
    const harness = new FakeHarness();
    harness.screenCapture = {
      captureId: "computer_use_0123456789abcdef0123456789abcdef.png",
      dataUrl: "data:image/png;base64,cHJpdmF0ZS1zY3JlZW4=",
    };
    const onScreenFrame = vi.fn();
    const onStream = vi.fn();
    const service = hostService({
      repository,
      harness,
      hostDeviceId: "desktop-1",
      onScreenFrame,
      onStream,
    });
    await service.initialize();
    await loggedPrompt(service, {
      commandId: "screen-prompt",
      subjectDigest: "b".repeat(64),
      conversationId: "screen-chat",
      senderDeviceId: "desktop-1",
      userMessageId: "screen-user",
      assistantMessageId: "screen-assistant",
      runId: "screen-run",
      text: "look",
      harnessKind: "hermes",
      createdAtMs: 2_000,
    });
    await service.waitForIdle();
    expect(onScreenFrame).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: "screen-chat",
      runId: "screen-run",
      captureId: harness.screenCapture.captureId,
      dataUrl: harness.screenCapture.dataUrl,
    }));
    expect(JSON.stringify((readThread(service, "screen-chat")).messages)).not.toContain("cHJpdmF0ZS1zY3JlZW4=");
    expect(JSON.stringify(onStream.mock.calls)).not.toContain("cHJpdmF0ZS1zY3JlZW4=");
  });

  it("commits prompts before harness execution and finalizes canonical history", async () => {
    const repository = new InMemoryExecutorStore();
    const harness = new FakeHarness();
    const committed = vi.fn();
    const streamed = vi.fn();
    const service = hostService({
      repository,
      harness,
      hostDeviceId: "desktop-1",
      onCommitted: committed,
      onStream: streamed,
    });
    await service.initialize();

    const result = await loggedPrompt(service, {
      commandId: "prompt-1",
      subjectDigest: "b".repeat(64),
      conversationId: "conversation-1",
      senderDeviceId: "mobile-1",
      userMessageId: "user-1",
      assistantMessageId: "assistant-1",
      runId: "run-1",
      text: "hello",
      harnessKind: "hermes",
      createdAtMs: 2_000,
    });
    expect(result.run).toMatchObject({ runId: "run-1", userMessageId: "user-1", assistantMessageId: "assistant-1" });

    await service.waitForIdle();
    const history = readThread(service, "conversation-1");
    expect(history.messages.map((message) => [message.messageId, message.status, message.text]))
      .toEqual([
        ["user-1", "final", "hello"],
        ["assistant-1", "final", "reply:hello"],
      ]);
    expect(harness.prompts).toEqual([{
      sessionId: "harness-1",
      requestId: "run-1",
      text: "hello",
    }]);
    expect(streamed).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: "conversation-1",
      kind: "text",
      text: "reply:hello",
    }));
    expect(committed).toHaveBeenCalledTimes(2);
  });

  it("keeps durable commits and runs successful when live projection observers are offline", async () => {
    const repository = new InMemoryExecutorStore();
    const harness = new FakeHarness();
    const observerFailure = new Error(
      "offline projection /Users/private/device token=super-secret",
    );
    const onError = vi.fn();
    const service = hostService({
      repository,
      harness,
      hostDeviceId: "desktop-1",
      onCommitted: () => Promise.reject(observerFailure),
      onStream: () => Promise.reject(observerFailure),
      onHarnessSessionEvidence: () => Promise.reject(observerFailure),
      onError,
    });
    await service.initialize();
    await expect(loggedPrompt(service, {
      commandId: "prompt-offline-observer",
      subjectDigest: "b".repeat(64),
      conversationId: "conversation-offline-observer",
      senderDeviceId: "mobile-1",
      userMessageId: "user-offline-observer",
      assistantMessageId: "assistant-offline-observer",
      runId: "run-offline-observer",
      text: "continue while another client is offline",
      harnessKind: "hermes",
      createdAtMs: 2_000,
    })).resolves.toMatchObject({ run: { runId: "run-offline-observer" } });

    await service.waitForIdle();
    const history = readThread(service, "conversation-offline-observer");
    expect(history.messages.map((message) => [message.messageId, message.status]))
      .toEqual([
        ["user-offline-observer", "final"],
        ["assistant-offline-observer", "final"],
      ]);
    expect(onError).toHaveBeenCalled();
    const errors = onError.mock.calls.map(([error]) => (error as Error).message);
    expect(new Set(errors)).toEqual(new Set([
      "Conversation changes were saved, but a live projection could not be delivered.",
    ]));
    expect(JSON.stringify(errors)).not.toContain("/Users/private");
    expect(JSON.stringify(errors)).not.toContain("super-secret");
  });

  it("serializes runs within one conversation and preserves the harness session", async () => {
    const repository = new InMemoryExecutorStore();
    const harness = new FakeHarness();
    const service = hostService({
      repository,
      harness,
      hostDeviceId: "desktop-1",
      maxConcurrentConversations: 2,
    });
    await service.initialize();
    await Promise.all([
      loggedPrompt(service, {
        commandId: "prompt-1",
        subjectDigest: "b".repeat(64),
        conversationId: "conversation-1",
        senderDeviceId: "desktop-1",
        userMessageId: "user-1",
        assistantMessageId: "assistant-1",
        runId: "run-1",
        text: "first",
        harnessKind: "hermes",
        createdAtMs: 2_000,
      }),
      loggedPrompt(service, {
        commandId: "prompt-2",
        subjectDigest: "c".repeat(64),
        conversationId: "conversation-1",
        senderDeviceId: "desktop-1",
        userMessageId: "user-2",
        assistantMessageId: "assistant-2",
        runId: "run-2",
        text: "second",
        harnessKind: "hermes",
        createdAtMs: 3_000,
      }),
    ]);
    await service.waitForIdle();
    expect(harness.prompts.map((prompt) => prompt.text)).toEqual(["first", "second"]);
    expect(new Set(harness.prompts.map((prompt) => prompt.sessionId))).toEqual(new Set(["harness-1"]));
  });

  it("reports the same redacted harness-session mapping after service restart", async () => {
    const repository = new InMemoryExecutorStore();
    const harness = new FakeHarness();
    const firstEvidence = vi.fn();
    const first = hostService({
      repository,
      harness,
      hostDeviceId: "desktop-1",
      onHarnessSessionEvidence: firstEvidence,
    });
    await first.initialize();
    await loggedPrompt(first, {
      commandId: "prompt-before-restart",
      subjectDigest: "b".repeat(64),
      conversationId: "conversation-restart",
      senderDeviceId: "desktop-1",
      userMessageId: "user-before-restart",
      assistantMessageId: "assistant-before-restart",
      runId: "run-before-restart",
      text: "before",
      harnessKind: "hermes",
      createdAtMs: 2_000,
    });
    await first.waitForIdle();

    const secondEvidence = vi.fn();
    const restarted = hostService({
      repository,
      harness,
      hostDeviceId: "desktop-1",
      onHarnessSessionEvidence: secondEvidence,
    });
    await restarted.initialize();
    await loggedPrompt(restarted, {
      commandId: "prompt-after-restart",
      subjectDigest: "c".repeat(64),
      conversationId: "conversation-restart",
      senderDeviceId: "desktop-1",
      userMessageId: "user-after-restart",
      assistantMessageId: "assistant-after-restart",
      runId: "run-after-restart",
      text: "after",
      harnessKind: "hermes",
      createdAtMs: 3_000,
    });
    await restarted.waitForIdle();

    expect(firstEvidence).toHaveBeenCalledWith({
      conversationId: "conversation-restart",
      harnessSessionDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      resolution: "created",
    });
    expect(secondEvidence).toHaveBeenCalledWith({
      conversationId: "conversation-restart",
      harnessSessionDigest: firstEvidence.mock.calls[0]![0].harnessSessionDigest,
      resolution: "loaded",
    });
  });

  it("runs an agent's thread in its named Hermes profile and never resumes another profile's session", async () => {
    const repository = new InMemoryExecutorStore(), harness = new FakeHarness();
    harness.createSession = async options => {
      harness.createdSessionOptions.push(options);
      harness.sessions.add("profile/research/session-1");
      return "profile/research/session-1";
    };
    // A session this thread had in the default profile before it was an agent's.
    await repository.initialize("desktop-1");
    harness.sessions.add("default-session");
    await repository.saveHarnessSession({ conversationId: "research", adapterId: "hermes-test", harnessKind: "hermes",
      harnessSessionId: "default-session", state: "active", updatedAtMs: 1 });
    const service = hostService({ repository, harness, hostDeviceId: "desktop-1",
      log: new TurnLog({ agentProfile: async conversationId => conversationId === "research" ? "research" : undefined }) });
    await service.initialize();
    for (const id of ["first", "second"]) {
      await loggedPrompt(service, { commandId: id, subjectDigest: "b".repeat(64), conversationId: "research", senderDeviceId: "desktop-1",
        userMessageId: `user-${id}`, assistantMessageId: `reply-${id}`, runId: `run-${id}`, text: id, harnessKind: "hermes", createdAtMs: 2000 });
      await service.waitForIdle();
    }
    expect(harness.createdSessionOptions.map(options => options.metadata?.profileId)).toEqual(["research"]);
    expect(harness.prompts.map(prompt => prompt.sessionId)).toEqual(["profile/research/session-1", "profile/research/session-1"]);
    expect(harness.loadedSessionOptions.map(entry => entry.sessionId)).toEqual(["profile/research/session-1"]);
    await service.dispose();
  });

  it("pins each Hermes conversation to its selected folder across a restart", async () => {
    const repository = new InMemoryExecutorStore();
    const harness = new FakeHarness();
    let defaultFolder = "/tmp/assistant-project-a";
    const options = {
      repository,
      harness,
      hostDeviceId: "desktop-1",
      workspaceForConversation: async () => defaultFolder,
    };
    const first = hostService(options);
    await first.initialize();
    for (const [index, folder] of ["a", "b"].entries()) {
      defaultFolder = `/tmp/assistant-project-${folder}`;
      const id = `conversation-${folder}`;
      await loggedPrompt(first, {
        commandId: `prompt-${folder}`,
        subjectDigest: String(index + 3).repeat(64),
        conversationId: id,
        senderDeviceId: "desktop-1",
        userMessageId: `user-${folder}`,
        assistantMessageId: `assistant-${folder}`,
        runId: `run-${folder}`,
        text: folder,
        harnessKind: "hermes",
        createdAtMs: 2_000 + index,
      });
      await first.waitForIdle();
    }
    expect(harness.createdSessionOptions.map((item) => item.cwd)).toEqual([
      "/tmp/assistant-project-a",
      "/tmp/assistant-project-b",
    ]);

    defaultFolder = "/tmp/assistant-project-c";
    const restarted = hostService(options);
    await restarted.initialize();
    await loggedPrompt(restarted, {
      commandId: "prompt-after-restart",
      subjectDigest: "9".repeat(64),
      conversationId: "conversation-a",
      senderDeviceId: "desktop-1",
      userMessageId: "user-after-restart",
      assistantMessageId: "assistant-after-restart",
      runId: "run-after-restart",
      text: "again",
      harnessKind: "hermes",
      createdAtMs: 3_000,
    });
    await restarted.waitForIdle();
    expect(harness.loadedSessionOptions.at(-1)).toEqual({
      sessionId: "harness-1",
      cwd: "/tmp/assistant-project-a",
    });
    expect((await repository.getHarnessSession("conversation-a", "hermes-test"))?.cwd)
      .toBe("/tmp/assistant-project-a");
  });

  it("recovers queued prompts but marks already-running work interrupted", async () => {
    const repository = new InMemoryExecutorStore(), log = new TurnLog();
    await repository.initialize("desktop-1");
    await admittedTurn(log, repository, {
      commandId: "prompt-queued",
      subjectDigest: "b".repeat(64),
      conversationId: "conversation-1",
      senderDeviceId: "desktop-1",
      userMessageId: "user-queued",
      assistantMessageId: "assistant-queued",
      runId: "run-queued",
      text: "queued",
      harnessKind: "hermes",
      createdAtMs: 2_000,
    });
    await admittedTurn(log, repository, {
      commandId: "prompt-running",
      subjectDigest: "c".repeat(64),
      conversationId: "conversation-1",
      senderDeviceId: "desktop-1",
      userMessageId: "user-running",
      assistantMessageId: "assistant-running",
      runId: "run-running",
      text: "running",
      harnessKind: "hermes",
      createdAtMs: 3_000,
    });
    await repository.startRun({
      conversationId: "conversation-1",
      runId: "run-running",
      adapterId: "hermes-test",
      harnessSessionId: "lost-session",
      startedAtMs: 4_000,
    });

    const harness = new FakeHarness();
    const service = hostService({
      log,
      repository,
      harness,
      hostDeviceId: "desktop-1",
    });
    await service.initialize();
    await service.waitForIdle();
    const history = readThread(service, "conversation-1");
    expect(history.messages.find((message) => message.messageId === "assistant-queued"))
      .toMatchObject({ status: "final", text: "reply:queued" });
    expect(history.messages.find((message) => message.messageId === "assistant-running"))
      .toMatchObject({ status: "error", finishReason: "error" });
    expect(harness.prompts.map((prompt) => prompt.requestId)).toEqual(["run-queued"]);
  });

  it.each(["running", "interrupted", "interrupted-detached"] as const)("observes the original native %s request on restart without another prompt", async state => {
    const repository = new InMemoryExecutorStore(), log = new TurnLog();
    await repository.initialize("desktop-1");
    await admittedTurn(log, repository, { commandId:"original-prompt", subjectDigest:"b".repeat(64), conversationId:"native-conversation", senderDeviceId:"desktop-1", userMessageId:"original-user", assistantMessageId:"original-assistant", runId:"original-request", text:"Do this once", harnessKind:"hermes", createdAtMs:2000 });
    await repository.startRun({ conversationId:"native-conversation", runId:"original-request", adapterId:"hermes-test", harnessSessionId:"companion:original-session", startedAtMs:3000 });
    if (state !== "running") await repository.finishRun({ conversationId:"native-conversation", runId:"original-request", state:"interrupted", errorCode:"native_human_outcome", completedAtMs:4000 });
    // Current binding has changed; recovery must use the run's original owner.
    await repository.saveHarnessSession({ conversationId:"native-conversation", adapterId:"hermes-test", harnessKind:"hermes", harnessSessionId:"companion:successor-session", state:"active", updatedAtMs:5000 });
    const harness: HarnessAdapter = new FakeHarness();
    harness.companionStatus = async () => ({ status:"ok", capability:{version:1,profileMessaging:false,isolatedModels:true,localWorkerOnly:true,nativeConversation:1} });
    const observed: unknown[] = [];
    harness.observeHumanTurn = async function* (sessionId, identity) {
      observed.push({sessionId,...identity});
      if (state === "interrupted-detached") throw new HarnessOutcomeUnknownError("Native observation disconnected; execution may still be active.");
      yield {kind:"complete",sessionId,requestId:identity.requestId,text:"Original committed reply.",nativeHumanOutcome:true};
    };
    const service = hostService({log,repository,harness,hostDeviceId:"desktop-1"});
    await service.initialize(); await service.waitForIdle();
    if (state === "interrupted-detached") {
      const cancel = vi.fn(async (_request: string, context?: {sessionId:string;conversationId:string}) => {expect(context).toEqual({sessionId:"companion:original-session",conversationId:"native-conversation"}); return {nativeHumanOutcome:true as const};});
      harness.cancel=cancel;
      await service.cancelRun({commandId:"stop-original",subjectDigest:"c".repeat(64),conversationId:"native-conversation",senderDeviceId:"desktop-1",runId:"original-request",cancelledAtMs:6000});
      await service.abortRunAfterCancellationAck("native-conversation","original-request");
      expect(cancel).toHaveBeenCalledTimes(1);
    }
    expect(observed).toEqual([{sessionId:"companion:original-session",conversationId:"native-conversation",requestId:"original-request"}]);
    expect((harness as FakeHarness).prompts).toEqual([]); expect((harness as FakeHarness).createdSessionOptions).toEqual([]);
    const history = readThread(service, "native-conversation");
    expect(history.messages.find(m=>m.messageId==="original-assistant")).toMatchObject(state === "interrupted-detached" ? {status:"cancelled",text:""} : {status:"final",text:"Original committed reply."});
    await service.dispose();
    const restarted = hostService({repository,harness,hostDeviceId:"desktop-1"});
    await restarted.initialize(); await restarted.waitForIdle();
    expect(observed).toHaveLength(1); await restarted.dispose();
  });

  it("preserves history and durably fails a queued run when its harness context is lost", async () => {
    const repository = new InMemoryExecutorStore(), log = new TurnLog();
    await repository.initialize("desktop-1");
    await repository.saveHarnessSession({
      conversationId: "conversation-context-loss",
      adapterId: "hermes-test",
      harnessKind: "hermes",
      harnessSessionId: "lost-session",
      state: "active",
      updatedAtMs: 2_000,
    });
    await admittedTurn(log, repository, {
      commandId: "prompt-context-loss",
      subjectDigest: "b".repeat(64),
      conversationId: "conversation-context-loss",
      senderDeviceId: "desktop-1",
      userMessageId: "user-context-loss",
      assistantMessageId: "assistant-context-loss",
      runId: "run-context-loss",
      text: "preserve this prompt",
      harnessKind: "hermes",
      createdAtMs: 3_000,
    });

    const harness = new FakeHarness();
    const onError = vi.fn();
    const service = hostService({
      log,
      repository,
      harness,
      hostDeviceId: "desktop-1",
      onError,
    });
    await service.initialize();
    await service.waitForIdle();

    const history = readThread(service, "conversation-context-loss");
    expect(history.messages).toEqual([
      expect.objectContaining({
        messageId: "user-context-loss",
        status: "final",
        text: "preserve this prompt",
      }),
      expect.objectContaining({
        messageId: "assistant-context-loss",
        status: "error",
        finishReason: "error",
        text: "",
      }),
    ]);
    expect(await repository.listRecoverableRuns()).toEqual([]);
    expect(await repository.getHarnessSession("conversation-context-loss", "hermes-test"))
      .toMatchObject({
        harnessSessionId: "lost-session",
        state: "unavailable",
      });
    expect(harness.prompts).toEqual([]);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("agent context for this conversation is unavailable"),
      }),
      expect.objectContaining({ runId: "run-context-loss" }),
    );
    const serialized = JSON.stringify({
      history,
      errors: onError.mock.calls.map(([error]) => ({
        message: (error as Error).message,
      })),
    });
    expect(serialized).not.toContain("/Users/private");
    expect(serialized).not.toContain("super-secret");
    expect(serialized).not.toContain("agent.json");
  });

  it.each(["allow_session", "allow_always"] as const)("preserves the entire script and Hermes' %s choice even when the code mentions computer_use", async (choice) => {
    const command = "execute_code <<'PY'\n# computer_use: capture the requested app\nprint('complete script')\nPY";
    const repository = new InMemoryExecutorStore();
    const harness = new PermissionHarness(command, "Run Python", ["allow_session", "allow_always"]);
    const service = hostService({repository, harness, hostDeviceId: "desktop-1"});
    await service.initialize();
    await loggedPrompt(service, {commandId:"code-prompt",subjectDigest:"b".repeat(64),conversationId:"code-chat",senderDeviceId:"desktop-1",userMessageId:"code-user",assistantMessageId:"code-reply",runId:"code-run",text:"Inspect the requested app",harnessKind:"hermes",createdAtMs:2000});
    await harness.permissionRequested;
    let approval: any;
    await vi.waitFor(() => {
      approval = turnLog(service).approvals.get("permission-1");
      expect(approval).toMatchObject({title:"execute_code",description:"Run Python",command,allowSession:true,allowAlways:true});
    });
    const decision = {commandId:"code-decision",subjectDigest:"c".repeat(64),conversationId:"code-chat",runId:"code-run",permissionRequestId:"permission-1",approvalSubjectDigest:approval.approvalSubjectDigest,senderDeviceId:"desktop-1",decision:choice,decidedAtMs:Date.now()};
    await expect(service.decideApproval(decision,{outcome:"selected",optionId:"allow_once"})).rejects.toThrow("recorded scope");
    expect(harness.decisions).toHaveLength(0);
    await service.decideApproval(decision,{outcome:"selected",optionId:choice});
    expect(harness.decisions).toEqual([{requestId:"permission-1",decision:{outcome:"selected",optionId:choice}}]);
    await service.waitForIdle();
    await service.dispose();
  });

  it.each([
    ["computer_use: scroll down x1", "Raw computer tool description must-not-persist", "scroll"],
    ["computer_use: focus 'com.apple.TextEdit' (raise)", "Allow computer_use to perform `focus_app`?", "focus app"],
    ["computer_use: 'cmd+s'", "Allow computer_use to perform `key`?", "press keys"],
  ])("persists safe approval summaries and applies a human decision once: %s", async (command, description, action) => {
    const repository = new InMemoryExecutorStore();
    const harness = new PermissionHarness(command, description);
    const service = hostService({
      repository,
      harness,
      hostDeviceId: "desktop-1",
    });
    await service.initialize();
    await loggedPrompt(service, {
      commandId: "prompt-approval",
      subjectDigest: "b".repeat(64),
      conversationId: "conversation-approval",
      senderDeviceId: "mobile-1",
      userMessageId: "user-approval",
      assistantMessageId: "assistant-approval",
      runId: "run-approval",
      text: "Use browser",
      harnessKind: "hermes",
      createdAtMs: 2_000,
    });
    await harness.permissionRequested;
    await vi.waitFor(() => expect(turnLog(service).approvals.has("permission-1")).toBe(true));
    expect(JSON.stringify(turnLog(service).approvalWrites)).not.toContain("must-not-persist");
    const approval = turnLog(service).approvals.get("permission-1")!;
    expect(approval).toMatchObject({
      permissionRequestId: "permission-1",
      toolCallId: "tool-call-1",
      title: "Computer control",
      description: `Allow Hermes to ${action} on this device?`,
      command,
      allowSession: false,
      allowAlways: false,
      status: "pending",
    });

    await expect(service.decideApproval({
      commandId: "decision-always",
      subjectDigest: "d".repeat(64),
      conversationId: "conversation-approval",
      runId: "run-approval",
      permissionRequestId: "permission-1",
      approvalSubjectDigest: approval.approvalSubjectDigest,
      senderDeviceId: "mobile-1",
      decision: "allow_always",
      decidedAtMs: 2_500,
    }, {
      outcome: "selected",
      optionId: "allow_always",
    })).rejects.toThrow("one-use decisions");
    expect(harness.decisions).toHaveLength(0);

    const input = {
      commandId: "decision-1",
      subjectDigest: "e".repeat(64),
      conversationId: "conversation-approval",
      runId: "run-approval",
      permissionRequestId: "permission-1",
      approvalSubjectDigest: approval.approvalSubjectDigest,
      senderDeviceId: "mobile-1",
      decision: "allow_once" as const,
      decidedAtMs: 3_000,
    };
    const applied = await service.decideApproval(input, {
      outcome: "selected",
      optionId: "allow_once",
    });
    expect(applied.action).toBe("approval.applied");
    expect(harness.decisions).toHaveLength(1);
    expect(await service.decideApproval(input, {
      outcome: "selected",
      optionId: "allow_once",
    })).toMatchObject({ duplicate: true, action: applied.action, approval: applied.approval });
    expect(harness.decisions).toHaveLength(1);
    await service.waitForIdle();
  });

  it.each([
    ['capture mode=som 0x0 window="<no on-screen window matched app=\'TextEdit\'; call list_apps>"', "failed", "error"],
    [String.raw`computer_use result
- **mode:** ax
- **width:** 0
- **height:** 0
- **summary:** capture mode=ax 0x0 window=\"<no on-screen window matched app='com.apple.TextEdit'; call list_apps>\"
0 interactable element(s):`, "failed", "error"],
    ['capture mode=vision 3456x2234 app=screen window="Full screen (composited)"\n0 interactable element(s):', "succeeded", "final"],
    ['capture mode=ax 0x0 window="Untitled"\n1 interactable element(s):', "succeeded", "final"],
  ])("persists the actual capture outcome: %s", async (receipt, toolStatus, status) => {
    const repository = new InMemoryExecutorStore();
    const service = hostService({ repository, harness: new CaptureReceiptHarness(receipt), hostDeviceId: "desktop-1" });
    await service.initialize();
    await loggedPrompt(service, { commandId: "capture-prompt", subjectDigest: "b".repeat(64), conversationId: "capture-chat",
      senderDeviceId: "desktop-1", userMessageId: "capture-user", assistantMessageId: "capture-assistant", runId: "capture-run",
      text: "Capture TextEdit", harnessKind: "hermes", createdAtMs: 2000 });
    await service.waitForIdle();
    const history = readThread(service, "capture-chat");
    const tool = history.messages.at(-1)!.parts.find(part => part.kind === "tool");
    expect(tool).toMatchObject({ title: "Computer · Capture screen", toolCallId: "capture-1", toolStatus, status });
    if (toolStatus === "failed") {
      expect(tool).toMatchObject({ resultText: expect.stringContaining("Open its window on the current desktop") });
    }
  });

  it("projects only allowlisted tool and source summaries into durable history", async () => {
    const repository = new InMemoryExecutorStore();
    const service = hostService({
      repository,
      harness: new SummaryHarness(),
      hostDeviceId: "desktop-1",
    });
    await service.initialize();
    await loggedPrompt(service, {
      commandId: "prompt-summary",
      subjectDigest: "b".repeat(64),
      conversationId: "conversation-summary",
      senderDeviceId: "desktop-1",
      userMessageId: "user-summary",
      assistantMessageId: "assistant-summary",
      runId: "run-summary",
      text: "Search",
      harnessKind: "hermes",
      createdAtMs: 2_000,
    });
    await service.waitForIdle();
    const history = readThread(service, "conversation-summary");
    const assistant = history.messages.at(-1)!;
    expect(assistant.parts).toEqual([
      expect.objectContaining({
        kind: "tool",
        ordinal: 0,
        toolId: "web.search",
        fabricAuditId: "fabric-audit-1",
      }),
      expect.objectContaining({
        kind: "tool",
        ordinal: 1,
        toolId: "agent.delegate",
        toolCallId: "delegated-child-1",
        toolStatus: "succeeded",
        summary: "Delegated Hermes task completed",
      }),
      expect.objectContaining({
        kind: "source",
        ordinal: 2,
        sourceId: "source-1",
        url: "https://example.com/",
      }),
      expect.objectContaining({ kind: "text", ordinal: 3, text: "Done" }),
    ]);
    expect(assistant.parts.map((part) => part.ordinal)).toEqual([0, 1, 2, 3]);
    expect(JSON.stringify(assistant)).not.toContain("must-not-persist");
    expect(JSON.stringify(assistant)).not.toContain("file:");
    expect(JSON.stringify(assistant)).not.toContain("javascript:");
  });

  it("routes assistant-companion through stock profile ACP, migrates legacy companion sessions, and prepares model route before session creation", async () => {
    const order: string[] = [];
    const harness = new FakeHarness();
    const repository = new InMemoryExecutorStore();
    await repository.initialize("desktop-1");
    await repository.saveHarnessSession({
      conversationId: DEFAULT_AGENT_ID,
      adapterId: harness.metadata.id,
      harnessKind: "hermes",
      harnessSessionId: "companion:legacy-session",
      cwd: "/workspace",
      state: "active",
      updatedAtMs: 1_000,
    });
    const resolveCompanionSession = vi.fn(async () => "companion:should-not-be-called");
    const memoryStatus = vi.fn(async () => { throw new Error("Legacy memory bridge unavailable"); });
    const originalCreate = harness.createSession.bind(harness);
    harness.createSession = async (options) => {
      order.push(`create:${String(options.metadata?.profileId ?? "")}`);
      const id = await originalCreate(options);
      return `profile/${String(options.metadata?.profileId ?? "default")}/${id}`;
    };
    const originalPrompt = harness.prompt.bind(harness);
    harness.prompt = async function* (sessionId, input, signal) {
      order.push(`prompt:${sessionId}`);
      yield* originalPrompt(sessionId, input, signal);
    };
    Object.assign(harness, { resolveCompanionSession, memoryStatus });
    const log = new TurnLog({
      agentProfile: async (conversationId: string) => conversationId === DEFAULT_AGENT_ID ? DEFAULT_AGENT_ID : undefined,
    }, "desktop-1");
    const service = hostService({
      repository,
      harness,
      hostDeviceId: "desktop-1",
      log,
      prepareRoute: async () => {
        order.push("prepareRoute");
        return "WINDOWS-HOST · ollama · qwen3.5:4b";
      },
      // The UI names the device as soon as the route is chosen, before the prompt runs.
      onRunRoute: (run, route) => { order.push(`route:${run.runId}:${route}`); },
    });
    await service.initialize();
    await loggedPrompt(service, {
      commandId: "cmd-acp-companion",
      subjectDigest: "c".repeat(64),
      conversationId: DEFAULT_AGENT_ID,
      senderDeviceId: "macbook-1",
      userMessageId: "user-acp-companion",
      assistantMessageId: "assistant-acp-companion",
      runId: "run-acp-companion",
      text: "Hello via ACP Gateway",
      harnessKind: "hermes",
      createdAtMs: 2_000,
    });
    await service.waitForIdle();
    expect(resolveCompanionSession).not.toHaveBeenCalled();
    expect(memoryStatus).not.toHaveBeenCalled();
    expect(order).toEqual([
      "prepareRoute",
      "route:run-acp-companion:WINDOWS-HOST · ollama · qwen3.5:4b",
      "create:assistant-companion",
      "prompt:profile/assistant-companion/harness-1",
    ]);
    const savedSession = await repository.getHarnessSession(DEFAULT_AGENT_ID, harness.metadata.id);
    expect(savedSession?.harnessSessionId).toBe("profile/assistant-companion/harness-1");
    const history = readThread(service, DEFAULT_AGENT_ID);
    expect(history.messages.at(-1)?.text).toBe("reply:Hello via ACP Gateway");
    await service.dispose();
  });

  it("shows a report continuation once when Hermes also offers its raw reply", async () => {
    const sessionId = "profile/assistant-companion/bot-chat";
    const harness = new FakeHarness();
    harness.sessions.add(sessionId);
    const repository = new InMemoryExecutorStore();
    await repository.initialize("desktop-1");
    await repository.saveHarnessSession({ conversationId: DEFAULT_AGENT_ID, adapterId: harness.metadata.id,
      harnessKind: "hermes", harnessSessionId: sessionId, cwd: "/workspace", state: "active", updatedAtMs: 1_000,
      botHistoryAfterSeq: 0 });
    const report = { assetId: "a".repeat(64), byteLength: 42, title: "findings.md" };
    let deliver: ((completion: HarnessCompletion) => void | Promise<void>) | undefined;
    Object.assign(harness, {
      subscribeCompletions: async (listener: typeof deliver) => { deliver = listener; return () => {}; },
      // The history copy keeps the blank line that preceded its removed Report line.
      readBotChatHistory: async () => ({ workers: [], pending: false, headSeq: 1,
        continuations: [{ id: "admission-1", text: "Found it.\n", resultReports: [report] }] }),
    });
    const service = hostService({ repository, harness, hostDeviceId: "desktop-1" });
    await service.initialize();
    await deliver!({ version: 1, deliveryId: `hermes-chat:${"b".repeat(64)}`, rowId: 1, sessionId, targetSessionId: sessionId,
      text: "Found it.\n\nReport: /documents/Avatar/Reports/findings.md", noticeId: "bot_chat_result",
      chatResult: { conversationId: DEFAULT_AGENT_ID } });
    expect(readThread(service, DEFAULT_AGENT_ID).messages.map(message => message.messageId))
      .toEqual(["hermes-bot-admission:admission-1"]);
    await service.dispose();
  });

  it("saves a worker that another worker asked as a thread under the asking worker's thread", async () => {
    const sessionId = "profile/assistant-companion/bot-chat";
    const harness = new FakeHarness();
    harness.sessions.add(sessionId);
    const repository = new InMemoryExecutorStore();
    await repository.initialize("desktop-1");
    await repository.saveHarnessSession({ conversationId: DEFAULT_AGENT_ID, adapterId: harness.metadata.id,
      harnessKind: "hermes", harnessSessionId: sessionId, cwd: "/workspace", state: "active", updatedAtMs: 1_000,
      botHistoryAfterSeq: 0 });
    const [research, relay] = ["a".repeat(64), "b".repeat(64)];
    let deliver: ((completion: HarnessCompletion) => void | Promise<void>) | undefined;
    Object.assign(harness, {
      subscribeCompletions: async (listener: typeof deliver) => { deliver = listener; return () => {}; },
      readBotChatHistory: async () => ({ pending: false, headSeq: 2, continuations: [], workers: [
        { deliveryId: research, profileId: "researcher", status: "settled", brief: "Research it", text: "Found it.", tools: [] },
        { deliveryId: relay, profileId: "default", status: "settled", brief: "Pass it on", text: "Passed on.", tools: [],
          parentDeliveryId: research },
      ] }),
    });
    const service = hostService({ repository, harness, hostDeviceId: "desktop-1" });
    await service.initialize();
    await deliver!({ version: 1, deliveryId: `hermes-chat:${"c".repeat(64)}`, rowId: 1, sessionId, targetSessionId: sessionId,
      text: "Done.", noticeId: "bot_chat_result", chatResult: { conversationId: DEFAULT_AGENT_ID } });
    const digest = async (deliveryId: string) => conversationWorkspaceValueDigest({ deliveryId });
    const researchThread = taskThreadId(DEFAULT_AGENT_ID, (await digest(research)).slice(0, 48));
    const relayTask = (await digest(relay)).slice(0, 12);
    const relayThread = taskThreadId(researchThread, relayTask);
    expect(readThread(service, relayThread).messages.map(message => message.text)).toEqual(["Pass it on", "Passed on."]);
    // Each worker reports to the thread that asked it.
    expect(readThread(service, researchThread).messages.map(message => message.messageId)).toContain(`task-report:${relayTask}`);
    expect(readThread(service, DEFAULT_AGENT_ID).messages.map(message => message.messageId))
      .not.toContain(`task-report:${relayTask}`);
    await service.dispose();
  });

  it("binds the companion session at Hermes' newest admission so results from before the binding stay out", async () => {
    const harness = new FakeHarness();
    const originalCreate = harness.createSession.bind(harness);
    harness.createSession = async (options) => `profile/${String(options.metadata?.profileId ?? "default")}/${await originalCreate(options)}`;
    // Admission 7 is a worker result an earlier conversation of this Hermes session already showed.
    const readBotChatHistory = vi.fn(async (_sessionId: string, afterSeq = 0) => ({ workers: [], pending: false, headSeq: 7,
      continuations: afterSeq < 7 ? [{ id: "earlier-admission", text: "An old result." }] : [] }));
    Object.assign(harness, { readBotChatHistory });
    const repository = new InMemoryExecutorStore();
    const log = new TurnLog({
      agentProfile: async (conversationId: string) => conversationId === DEFAULT_AGENT_ID ? DEFAULT_AGENT_ID : undefined,
    }, "desktop-1");
    const service = hostService({ repository, harness, hostDeviceId: "desktop-1", log });
    await service.initialize();
    await loggedPrompt(service, { commandId: "cmd-watermark", subjectDigest: "e".repeat(64), conversationId: DEFAULT_AGENT_ID,
      senderDeviceId: "desktop-1", userMessageId: "user-watermark", assistantMessageId: "assistant-watermark",
      runId: "run-watermark", text: "Something unrelated", harnessKind: "hermes", createdAtMs: 2_000 });
    await service.waitForIdle();
    const binding = await repository.getHarnessSession(DEFAULT_AGENT_ID, harness.metadata.id);
    expect(binding).toMatchObject({ harnessSessionId: "profile/assistant-companion/harness-1", botHistoryAfterSeq: 7 });
    expect(readThread(service, DEFAULT_AGENT_ID).messages.map(message => message.text))
      .toEqual(["Something unrelated", "reply:Something unrelated"]);
    expect(readBotChatHistory.mock.calls.some(([, afterSeq]) => afterSeq !== undefined && afterSeq < 7)).toBe(false);
    await service.dispose();
  });

  it("shows results that settled while the app was closed before the first question is answered", async () => {
    const sessionId = "profile/assistant-companion/bot-chat";
    const harness = new FakeHarness();
    harness.sessions.add(sessionId);
    const repository = new InMemoryExecutorStore();
    await repository.initialize("desktop-1");
    await repository.saveHarnessSession({ conversationId: DEFAULT_AGENT_ID, adapterId: harness.metadata.id,
      harnessKind: "hermes", harnessSessionId: sessionId, cwd: "/workspace", state: "active", updatedAtMs: 1_000,
      botHistoryAfterSeq: 3 });
    const readBotChatHistory = vi.fn(async (_sessionId: string, afterSeq = 0) => {
      // A slow Hermes read must still land before the reply.
      await new Promise(resolve => setTimeout(resolve, 30));
      return { workers: [], pending: false, headSeq: 4,
        continuations: afterSeq < 4 ? [{ id: "while-closed", text: "Finished while you were away." }] : [] };
    });
    Object.assign(harness, { readBotChatHistory, subscribeCompletions: async () => () => {} });
    const log = new TurnLog({
      agentProfile: async (conversationId: string) => conversationId === DEFAULT_AGENT_ID ? DEFAULT_AGENT_ID : undefined,
    }, "desktop-1");
    const service = hostService({ repository, harness, hostDeviceId: "desktop-1", log, deferSessionReattachment: true });
    // What the thread already shows when Hermes receives the question.
    let shownAtPrompt: string[] = [];
    const originalPrompt = harness.prompt.bind(harness);
    harness.prompt = async function* (promptSessionId, input, signal) {
      shownAtPrompt = readThread(service, DEFAULT_AGENT_ID).messages.map(message => message.text);
      yield* originalPrompt(promptSessionId, input, signal);
    };
    await service.initialize();
    await loggedPrompt(service, { commandId: "cmd-first", subjectDigest: "f".repeat(64), conversationId: DEFAULT_AGENT_ID,
      senderDeviceId: "desktop-1", userMessageId: "user-first", assistantMessageId: "assistant-first",
      runId: "run-first", text: "Unrelated question", harnessKind: "hermes", createdAtMs: 2_000 });
    await service.waitForIdle();
    const texts = readThread(service, DEFAULT_AGENT_ID).messages.map(message => message.text);
    expect(texts.filter(text => text === "Finished while you were away.")).toHaveLength(1);
    expect(shownAtPrompt).toContain("Finished while you were away.");
    expect(readBotChatHistory.mock.calls.every(([, afterSeq]) => afterSeq === 3)).toBe(true);
    await service.dispose();
  });

  it("never records again a Hermes result the person deleted from the chat", async () => {
    const sessionId = "profile/assistant-companion/bot-chat";
    const harness = new FakeHarness();
    harness.sessions.add(sessionId);
    const repository = new InMemoryExecutorStore();
    await repository.initialize("desktop-1");
    await repository.saveHarnessSession({ conversationId: DEFAULT_AGENT_ID, adapterId: harness.metadata.id,
      harnessKind: "hermes", harnessSessionId: sessionId, cwd: "/workspace", state: "active", updatedAtMs: 1_000,
      botHistoryAfterSeq: 0 });
    Object.assign(harness, {
      subscribeCompletions: async () => () => {},
      readBotChatHistory: async () => ({ workers: [], pending: false, headSeq: 2, continuations: [
        { id: "deleted", text: "An old report the person removed." },
        { id: "kept", text: "A new result." },
      ] }),
    });
    const removedMessageIds = ["hermes-bot-admission:deleted"];
    let log: TurnLog | undefined;
    log = new TurnLog({
      agentProfile: async (conversationId: string) => conversationId === DEFAULT_AGENT_ID ? DEFAULT_AGENT_ID : undefined,
      transcript: async conversationId => {
        const transcript = log!.transcript(conversationId) ?? { contract: "assistant.replicated-transcript/1" as const, conversationId,
          accountWorkspaceId: "test", projectionDigest: "a".repeat(64), completeness: "complete" as const, pendingParentCount: 0, items: [] };
        return { ...transcript, removedMessageIds };
      },
    }, "desktop-1");
    const service = hostService({ repository, harness, hostDeviceId: "desktop-1", log });
    await service.initialize();
    await service.waitForIdle();
    expect(readThread(service, DEFAULT_AGENT_ID).messages.map(message => message.text)).toEqual(["A new result."]);
    await service.dispose();
  });

  describe("a turn prepared while the person is still talking", () => {
    const setup = async () => {
      const order: string[] = [];
      const state = { inputs: "a", route: async () => "Local model" as string | null };
      const repository = new InMemoryExecutorStore();
      const harness = new FakeHarness();
      const load = vi.spyOn(harness, "loadSession");
      const create = vi.spyOn(harness, "createSession");
      const service = hostService({ repository, harness, hostDeviceId: "desktop-1",
        prepareRoute: async () => { order.push("route"); return state.route(); },
        routeInputs: async () => state.inputs,
        onRunRoute: (_run, route) => { order.push(`run:${route}`); },
      });
      await service.initialize();
      const opened = () => load.mock.calls.length + create.mock.calls.length;
      const send = async (id: string) => { await loggedPrompt(service, prompt(id)); await service.waitForIdle(); };
      return { order, state, repository, harness, service, opened, send, conversationId: prompt("first").conversationId };
    };

    it("is used by the next message once, and repeated calls prepare once", async () => {
      const { order, harness, service, opened, send, conversationId } = await setup();
      service.prepareTurn(conversationId);
      service.prepareTurn(conversationId);
      await vi.waitFor(() => expect(opened()).toBe(1));
      await send("first");
      expect(order).toEqual(["route", "run:Local model"]);
      expect(opened()).toBe(1);
      expect(harness.prompts).toHaveLength(1);
      await send("second");
      expect(order).toEqual(["route", "run:Local model", "route", "run:Local model"]);
      expect(opened()).toBe(2);
      await service.dispose();
    });

    it("is dropped when the saved model choice changed or it is too old", async () => {
      const { order, state, service, opened, send, conversationId } = await setup();
      service.prepareTurn(conversationId);
      await vi.waitFor(() => expect(opened()).toBe(1));
      state.inputs = "b";
      await send("first");
      expect(order.filter(step => step === "route")).toHaveLength(2);
      service.prepareTurn(conversationId);
      await vi.waitFor(() => expect(opened()).toBe(3));
      const later = Date.now() + 31_000;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => later);
      try { await send("second"); } finally { clock.mockRestore(); }
      expect(order.filter(step => step === "route")).toHaveLength(4);
      await service.dispose();
    });

    it("leaves a failure to the message, which tries again", async () => {
      const { order, state, harness, service, send, conversationId } = await setup();
      state.route = async () => { state.route = async () => "Local model"; throw new Error("busy"); };
      service.prepareTurn(conversationId);
      await vi.waitFor(() => expect(order).toEqual(["route"]));
      await send("first");
      expect(order).toEqual(["route", "route", "run:Local model"]);
      expect(harness.prompts).toHaveLength(1);
      await service.dispose();
    });

    it("never waits on the message it was asked for during", async () => {
      const { state, harness, service, conversationId } = await setup();
      let release!: () => void;
      state.route = () => new Promise(done => { release = () => done("Local model"); });
      await loggedPrompt(service, prompt("first"));
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      state.route = async () => "Local model";
      await loggedPrompt(service, prompt("second"));
      service.prepareTurn(conversationId);
      release();
      await service.waitForIdle();
      expect(harness.prompts).toHaveLength(2);
      await service.dispose();
    });
  });

  it("finalizes with model_unavailable without creating a session when prepareRoute finds no runnable model", async () => {
    const repository = new InMemoryExecutorStore();
    const harness = new FakeHarness();
    const createSpy = vi.spyOn(harness, "createSession");
    const log = new TurnLog({
      agentProfile: async (conversationId: string) => conversationId === DEFAULT_AGENT_ID ? DEFAULT_AGENT_ID : undefined,
    }, "desktop-1");
    const service = hostService({
      repository,
      harness,
      hostDeviceId: "desktop-1",
      log,
      prepareRoute: async () => { throw new ModelRouteUnavailableError(); },
    });
    await service.initialize();
    await loggedPrompt(service, {
      commandId: "cmd-no-model",
      subjectDigest: "d".repeat(64),
      conversationId: DEFAULT_AGENT_ID,
      senderDeviceId: "desktop-1",
      userMessageId: "user-no-model",
      assistantMessageId: "assistant-no-model",
      runId: "run-no-model",
      text: "Hello",
      harnessKind: "hermes",
      createdAtMs: 2_000,
    });
    await service.waitForIdle();
    expect(createSpy).not.toHaveBeenCalled();
    expect(await repository.getRun("run-no-model")).toMatchObject({
      state: "error",
      errorCode: "model_unavailable",
    });
    await service.dispose();
  });

  it("says the model could not be saved, not that the agent context is missing, when Hermes refuses it", async () => {
    const repository = new InMemoryExecutorStore();
    const log = new TurnLog({
      agentProfile: async (conversationId: string) => conversationId === DEFAULT_AGENT_ID ? DEFAULT_AGENT_ID : undefined,
    }, "desktop-1");
    const service = hostService({
      repository,
      harness: new FakeHarness(),
      hostDeviceId: "desktop-1",
      log,
      prepareRoute: async () => { throw new Error("Wait until conversations and work are idle before changing models"); },
    });
    await service.initialize();
    await loggedPrompt(service, {
      commandId: "cmd-busy-model",
      subjectDigest: "e".repeat(64),
      conversationId: DEFAULT_AGENT_ID,
      senderDeviceId: "desktop-1",
      userMessageId: "user-busy-model",
      assistantMessageId: "assistant-busy-model",
      runId: "run-busy-model",
      text: "Hello",
      harnessKind: "hermes",
      createdAtMs: 2_000,
    });
    await service.waitForIdle();
    const run = await repository.getRun("run-busy-model");
    expect(run).toMatchObject({ state: "error", errorCode: "model_unavailable" });
    expect(run?.errorMessage).toContain("could not switch this profile to its configured model");
    await service.dispose();
  });
});

/**
 * The executor over the real native replica store: the Rust crate on SQLite in a
 * child process, the production desktop replication wiring and host service, and
 * a fake Hermes. Build the bridge with `cargo build --example replica_harness
 * --features replica-harness` or set ASSISTANT_REPLICA_HARNESS.
 */
const harnessPath = process.env.ASSISTANT_REPLICA_HARNESS
  ?? fileURLToPath(new URL(`../../../crates/conversation-store/target/debug/examples/replica_harness${process.platform === "win32" ? ".exe" : ""}`, import.meta.url));
describe.skipIf(!existsSync(harnessPath))("the executor writes its log", () => {
  /** One desktop over the real native store, with an optional paired phone and a harness of the test's choosing. */
  async function nativeExecutor(harness: FakeHarness, pairedPhone?: Awaited<ReturnType<typeof createDeviceSigningIdentity>>) {
    const child = spawn(harnessPath, [], { stdio: ["pipe", "pipe", "pipe"] });
    const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
    let next = 0;
    createInterface({ input: child.stdout }).on("line", line => {
      const response = JSON.parse(line) as { id: number; ok: boolean; value?: unknown; error?: string };
      const waiter = pending.get(response.id);
      pending.delete(response.id);
      if (response.ok) waiter?.resolve(response.value ?? null); else waiter?.reject(new Error(response.error));
    });
    child.stderr.on("data", chunk => console.error(String(chunk)));
    const call = (message: Record<string, unknown>) => new Promise<unknown>((resolve, reject) => {
      const id = ++next;
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ ...message, id })}\n`);
    });
    const directory = mkdtempSync(join(tmpdir(), "assistant-executor-"));
    const identity = await createDeviceSigningIdentity("desktop-1");
    await call({ op: "open", device: "desktop-1", host: true, path: join(directory, "host.sqlite3"), identity });
    await call({ op: "seed_host", device: "desktop-1", peers: pairedPhone ? [{ deviceId: "phone", publicKey: pairedPhone.publicKey }] : [] });
    let nowMs = 1_764_000_000_000;
    const invoke = (request: NativeReplicaRequest) => call({ op: "execute", device: "desktop-1", request, nowMs: (nowMs += 1) });
    const history = await createDesktopHistoryReplication({
      invoke, accountId: "account-uid", hostDeviceId: "desktop-1", hostDisplayName: "Desktop",
      listPairedDevices: async () => pairedPhone ? [{ deviceId: "phone", signingPublicKey: JSON.stringify(pairedPhone.publicKey),
        pairingEpoch: "epoch" } as never] : [],
      routes: () => ({ connectedDevices: [] }), send: async () => undefined, committed: async () => undefined,
    });
    const repository = new InMemoryExecutorStore();
    // The in-memory execution store keeps no harness session in the Rust database, which the session
    // reservation checks; that check has its own Rust tests. Everything else is the real store.
    const service = new ConversationHostService({ repository, harness, hostDeviceId: "desktop-1",
      replicatedExecution: { ...history.execution!, reserveSessionRun: async () => ({ decision: "ready" }) } });
    await service.initialize();
    return {
      history, service, call, nowMs: () => nowMs,
      async close() {
        await service.dispose();
        child.kill();
        await new Promise<void>(done => child.once("exit", () => done()));
        rmSync(directory, { recursive: true, force: true });
      },
    };
  }

  it("authors the reply and run state of a turn it ran, and a second turn needs no gate", async () => {
    const executor = await nativeExecutor(new FakeHarness());
    try {
      const { service, history } = executor;
      await service.submitLocalTurn(DEFAULT_AGENT_ID, "plan my morning");
      await service.waitForIdle();
      await service.submitLocalTurn(DEFAULT_AGENT_ID, "and the afternoon");
      await service.waitForIdle();

      const transcript = (await history.transcript(DEFAULT_AGENT_ID))!;
      const messages = transcript.items.flatMap(item => item.kind === "message" ? [item.message] : []);
      expect(messages.map(message => [message.role, message.text, message.runState])).toEqual([
        ["user", "plan my morning", "complete"], ["assistant", "reply:plan my morning", "complete"],
        ["user", "and the afternoon", "complete"], ["assistant", "reply:and the afternoon", "complete"],
      ]);
      expect(transcript.items.some(item => item.kind === "divergence")).toBe(false);
      // The replies are the executor's own signed entries, not a copy of the execution store.
      expect(await executor.call({ op: "execute", device: "desktop-1", nowMs: executor.nowMs(), request: { type: "transcript", conversationId: DEFAULT_AGENT_ID } }))
        .toMatchObject({ completeness: "complete" });
    } finally {
      await executor.close();
    }
  }, 60_000);

  it("ends the calls a stopped host left open, once, and not the one still running", async () => {
    const executor = await nativeExecutor(new FakeHarness());
    try {
      const { service, history } = executor;
      for (const callId of ["cut-off", "live"]) {
        await service.submitLocalTurn(DEFAULT_AGENT_ID, `said in ${callId}`, callId);
        await service.waitForIdle();
      }
      const ends = async () => (await history.transcript(DEFAULT_AGENT_ID))!.items
        .flatMap(item => item.kind === "message" && item.message.role === "system" ? [[item.message.messageId, item.message.text]] : []);
      for (let start = 0; start < 2; start++) await service.recordUnfinishedVoiceCalls(DEFAULT_AGENT_ID, "live");
      expect(await ends()).toEqual([["call-end:cut-off", expect.stringMatching(/^Voice call lasted /)]]); // This store runs on its own clock, so the length means nothing here.
    } finally {
      await executor.close();
    }
  }, 60_000);

  it("writes an approval's state into its log as it is asked, decided and applied, and only the exact action can be decided", async () => {
    const phone = await createDeviceSigningIdentity("phone");
    const harness = new PermissionHarness();
    const executor = await nativeExecutor(harness, phone);
    try {
      const { service, history } = executor;
      await service.submitLocalTurn(DEFAULT_AGENT_ID, "run it");
      await harness.permissionRequested;
      const registers = async () => history.store.approvalRegisters(DEFAULT_AGENT_ID);
      await vi.waitFor(async () => expect((await registers()).map(register => register.status)).toEqual(["pending"]));
      const [pending] = await registers();
      expect(pending).toMatchObject({ permissionRequestId: "permission-1", executorDeviceId: "desktop-1", allowSession: false,
        executorEpoch: service.workspaceMetadata!.hostEpoch });
      const decide = (overrides: Partial<DecideApprovalInput> = {}) => service.decideApproval({ commandId: "decide-1",
        subjectDigest: "c".repeat(64), conversationId: DEFAULT_AGENT_ID, runId: pending!.runId, permissionRequestId: "permission-1",
        approvalSubjectDigest: pending!.approvalSubjectDigest, senderDeviceId: "phone", decision: "allow_once", decidedAtMs: Date.now(),
        ...overrides }, { outcome: "selected", optionId: "allow_once" });
      await expect(decide({ approvalSubjectDigest: "d".repeat(64) })).rejects.toThrow("does not match");
      await expect(decide({ runId: "another-run" })).rejects.toThrow("does not match");
      await decide();
      await service.waitForIdle();
      // The last write wins: applied, decided by the device that decided it. A late decision finds nothing pending.
      expect(await registers()).toMatchObject([{ permissionRequestId: "permission-1", status: "applied", decidedByDeviceId: "phone" }]);
      await expect(decide({ commandId: "decide-2" })).rejects.toThrow("no longer available");
    } finally {
      await executor.close();
    }
  }, 60_000);

  it("closes an approval nobody answered through this app when its run ends", async () => {
    const harness = new PermissionHarness();
    const executor = await nativeExecutor(harness);
    try {
      const { service, history } = executor;
      await service.submitLocalTurn(DEFAULT_AGENT_ID, "run it");
      await harness.permissionRequested;
      await vi.waitFor(async () => expect((await history.store.approvalRegisters(DEFAULT_AGENT_ID)).map(register => register.status)).toEqual(["pending"]));
      // Hermes settles the request itself (for example in its own terminal), so the run ends with it still pending.
      await harness.respondToPermission("permission-1", { outcome: "selected", optionId: "allow_once" });
      await service.waitForIdle();
      expect((await history.store.approvalRegisters(DEFAULT_AGENT_ID)).map(register => register.status)).toEqual(["cancelled"]);
    } finally {
      await executor.close();
    }
  }, 60_000);
});
