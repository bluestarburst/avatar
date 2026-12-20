// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: native.listen }));
import { nativeBackgroundTurn, TauriHermesHarnessAdapter, type NativeHarnessEvent } from "../src/tauriBridge.js";

afterEach(() => {
  native.invoke.mockReset();
  native.listen.mockReset();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

it.each(["old-session", ""])("does not attribute a foreign or missing session (%s) to the foreground request", async (eventSessionId) => {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  let listener!: (event: { payload: NativeHarnessEvent }) => void;
  native.listen.mockImplementation(async (_name, callback) => { listener = callback; return vi.fn(); });
  native.invoke.mockImplementation(async (command, args) => {
    if (command !== "assistant_desktop_harness_prompt") return;
    for (const [kind, payload] of [
      ["agent_message_chunk", { sessionUpdate: "agent_message_chunk" }],
      ["permission_request", { id: 7, params: { sessionId: eventSessionId } }],
    ] as const) {
      listener({ payload: { requestId: args.requestId, sessionId: eventSessionId, kind, text: "old reply", payload } });
    }
    listener({ payload: { requestId: "old-request", sessionId: args.sessionId,
      kind: "agent_message_chunk", text: "another run", payload: {} } });
    listener({ payload: { requestId: args.requestId, sessionId: args.sessionId,
      kind: "agent_message_chunk", text: "foreground reply", payload: {} } });
    return "foreground reply";
  });
  const adapter = new TauriHermesHarnessAdapter(() => "fixture-model");
  const events = [];
  for await (const event of adapter.prompt("foreground-session", {
    requestId: "foreground-request", text: "hello",
  }, new AbortController().signal)) events.push(event);
  expect(events.map(event => event.kind)).toEqual(["message", "complete"]);
  expect(events[0]?.text).toBe("foreground reply");
  expect(events.every(event => event.sessionId === "foreground-session")).toBe(true);
});

it("streams Hermes reasoning as thought events and keeps it out of the reply", async () => {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  let listener!: (event: { payload: NativeHarnessEvent }) => void;
  native.listen.mockImplementation(async (_name, callback) => { listener = callback; return vi.fn(); });
  native.invoke.mockImplementation(async (command, args) => {
    if (command !== "assistant_desktop_harness_prompt") return;
    const send = (kind: string, update: Record<string, unknown>, text?: string) =>
      listener({ payload: { requestId: args.requestId, sessionId: args.sessionId, kind, ...(text ? { text } : {}), payload: update } });
    // The host sets `text` for message chunks only; a thought's text lives in the update.
    send("agent_thought_chunk", { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Counting " } });
    send("agent_thought_chunk", { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "to sixty." } });
    send("agent_message_chunk", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "one two" } }, "one two");
    return "one two";
  });
  const adapter = new TauriHermesHarnessAdapter(() => "fixture-model");
  const events = [];
  for await (const event of adapter.prompt("foreground-session", { requestId: "foreground-request", text: "count" },
    new AbortController().signal)) events.push(event);
  expect(events.map(event => [event.kind, event.kind === "complete" || event.kind === "thought" || event.kind === "message" ? event.text : undefined]))
    .toEqual([["thought", "Counting "], ["thought", "to sixty."], ["message", "one two"], ["complete", "one two"]]);
});

it("keeps reasoning text on a background worker turn", () => {
  const deliveryId = "b".repeat(64);
  const turn = { version: 1, role: "worker", phase: "started", deliveryId, requestId: `bot:${deliveryId}`,
    sessionId: `bot-dm:research:${deliveryId}`, sourceSessionId: "profile/assistant-companion/bot-chat-canonical-1",
    sourceConversationId: "assistant-companion", sourceRunId: "run-1", brief: "Research.", profileId: "research" };
  const update = { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Weighing sources" } };
  const result = nativeBackgroundTurn({ kind: "background_turn", sessionId: turn.sessionId, requestId: turn.requestId,
    payload: { turn, kind: "agent_thought_chunk", event: update } });
  expect(result?.event).toMatchObject({ kind: "thought", text: "Weighing sources" });
});

it("validates stock ACP Bot Mode worker events while rejecting unsafe profile or session ids", () => {
  const deliveryId = "a".repeat(64);
  const makeBotModeEvent = (overrides: Record<string, unknown> = {}): NativeHarnessEvent => {
    const profileId = String(overrides.profileId ?? "research");
    const sessionId = String(overrides.sessionId ?? `bot-dm:${profileId}:${deliveryId}`);
    return {
      kind: "background_turn",
      sessionId,
      requestId: `bot:${deliveryId}`,
      payload: {
        turn: {
          version: 1,
          role: "worker",
          phase: "offered",
          deliveryId,
          requestId: `bot:${deliveryId}`,
          sessionId,
          sourceSessionId: "profile/assistant-companion/bot-chat-canonical-1",
          sourceConversationId: "assistant-companion",
          sourceRunId: "run-1",
          brief: "Research 3D Gaussian Splatting.",
          profileId,
          ...overrides,
        },
      },
    };
  };

  expect(nativeBackgroundTurn(makeBotModeEvent())).toBeDefined();
  expect(nativeBackgroundTurn(makeBotModeEvent({ profileId: "assistant-companion" }))).toBeUndefined();
  expect(nativeBackgroundTurn(makeBotModeEvent({ profileId: "../research" }))).toBeUndefined();
  expect(nativeBackgroundTurn(makeBotModeEvent({ sessionId: "bot-dm:other:" + deliveryId }))).toBeUndefined();
  expect(nativeBackgroundTurn(makeBotModeEvent({ sourceSessionId: "profile/other/bot-chat-1" }))).toBeUndefined();
});
