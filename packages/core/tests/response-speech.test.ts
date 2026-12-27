import { afterEach, expect, it, vi } from "vitest";
import { nextSpeechSentence, ResponseSpeech, spokenText } from "../src/speech/responseSpeech.js";
import type { CanonicalConversationMessage } from "../src/conversation/workspaceProtocol.js";

afterEach(() => vi.useRealTimers());
it("starts on a safe first clause and preserves the exact remaining range", () => {
  const first = "I found the earliest appointment,";
  const text = first + " and it is tomorrow morning";
  expect(nextSpeechSentence(first, 0, false)).toBeUndefined();
  expect(nextSpeechSentence(text, 0, false)).toBe(first.length);
  expect(nextSpeechSentence(text, first.length, false)).toBeUndefined();
  expect(nextSpeechSentence(text, first.length, true)).toBe(text.length);
  expect(nextSpeechSentence(text, 0, true)).toBe(text.length);
  for (const unsafe of ["See https://example.org/folder, and", "The total in the account is 123,456 dollars", "[An unfinished link label, and"]) {
    expect(nextSpeechSentence(unsafe, 0, false)).toBeUndefined();
  }
  const long = "The available appointment times for tomorrow morning are now listed in your calendar for review";
  const end = nextSpeechSentence(long, 0, false)!;
  expect(end).toBeGreaterThanOrEqual(72);
  expect(long[end]).toBe(" ");
});
it("speaks each newly committed reply once, without replaying hydrated or disabled history", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-04T18:00:00Z"));
  const spoken: string[] = [];
  const owner = new ResponseSpeech(message => spoken.push(message.text));
  const reply = (id: string, status: CanonicalConversationMessage["status"], finalizedAt: string | null,
    finishReason: CanonicalConversationMessage["finishReason"] = "stop"): CanonicalConversationMessage => ({
    messageId: id, conversationId: "companion", messageOrdinal: "1", role: "assistant", authorDeviceId: null,
    commandId: null, runId: null, status, text: id, finishReason,
    createdAt: "2026-10-04T18:00:00Z", finalizedAt, parts: [],
  });
  const now = "2026-10-04T18:00:01Z";
  const old = reply("old", "final", "2026-10-04T17:59:59Z");
  owner.observe([old, reply("new", "streaming", null)], true);
  expect(spoken).toEqual([]);
  const final = reply("new", "final", now);
  owner.observe([old, final], true);
  await vi.waitFor(() => expect(spoken).toEqual(["new"]));
  owner.observe([final], true); // full chat and avatar share this same owner
  owner.observe([reply("cancelled", "cancelled", now), reply("error", "error", now), reply("tool", "final", now, "tool")], true);
  const disabled = reply("disabled", "final", now);
  owner.observe([disabled], false);
  owner.observe([disabled, final], true);
  owner.observe([reply("next", "final", now)], true);
  await vi.waitFor(() => expect(spoken).toEqual(["new", "next"]));
});

it("warms during generation and reads completed sentences in order before finalization, without replaying the final text", async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-11T18:00:00Z"));
  const spoken: string[] = []; let release!: () => void;
  const prepare = vi.fn(async () => undefined);
  const owner = new ResponseSpeech(async message => {
    spoken.push(message.text);
    if (spoken.length === 1) await new Promise<void>(resolve => { release = resolve; });
  }, prepare);
  const message: CanonicalConversationMessage = {
    messageId: "stream", conversationId: "chat", messageOrdinal: "1", role: "assistant", authorDeviceId: null,
    commandId: null, runId: "run", status: "streaming", text: "", finishReason: null,
    createdAt: "2026-10-11T18:00:01Z", finalizedAt: null, parts: [],
  };
  owner.observe([message], true);
  await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
  owner.observe([{ ...message, text: "Dr. Lee measured 3.14 units. Next" }], true);
  await vi.waitFor(() => expect(spoken).toEqual(["Dr. Lee measured 3.14 units."]));
  owner.observe([{ ...message, text: "Dr. Lee measured 3.14 units. Next result! Last fragment" }], true);
  expect(spoken).toHaveLength(1); // the next sentence must not interrupt the current one
  release(); await vi.waitFor(() => expect(spoken).toHaveLength(2));
  const final = { ...message, status: "final" as const, text: "Dr. Lee measured 3.14 units. Next result! Last fragment", finalizedAt: "2026-10-11T18:00:04Z", finishReason: "stop" as const };
  owner.observe([final], true); owner.observe([final], true);
  await vi.waitFor(() => expect(spoken).toEqual(["Dr. Lee measured 3.14 units.", "Next result!", "Last fragment"]));
  expect(prepare).toHaveBeenCalledTimes(1);
});

it.each(["stop", "cancelled", "disabled"])("drops queued sentences on %s without speaking private reasoning", async action => {
  const spoken: string[] = []; let release!: () => void;
  const owner = new ResponseSpeech(async message => {
    spoken.push(message.text); await new Promise<void>(resolve => { release = resolve; });
  });
  const message: CanonicalConversationMessage = {
    messageId: "live", conversationId: "chat", messageOrdinal: "1", role: "assistant", authorDeviceId: null,
    commandId: null, runId: "run", status: "streaming", text: "First sentence. Queued sentence. Tail", finishReason: null,
    createdAt: new Date(Date.now() + 1000).toISOString(), finalizedAt: null,
    parts: [{ kind: "reasoning", partId: "secret", messageId: "live", ordinal: 0, status: "streaming", text: "Private thoughts." }],
  };
  owner.observe([message], true);
  await vi.waitFor(() => expect(spoken).toEqual(["First sentence."]));
  if (action === "stop") owner.stop();
  else owner.observe([{ ...message, status: action === "cancelled" ? "cancelled" : "streaming" }], action !== "disabled");
  release();
  owner.observe([{ ...message, status: "final", finalizedAt: new Date().toISOString() }], true);
  await Promise.resolve(); expect(spoken).toEqual(["First sentence."]);
});


it("speaks readable Markdown labels but excludes code and tool/reasoning parts", async () => {
  const spoken: string[] = [];
  const owner = new ResponseSpeech(message => { spoken.push(message.text); });
  const message: CanonicalConversationMessage = {
    messageId: "markdown", conversationId: "chat", messageOrdinal: "1", role: "assistant", authorDeviceId: null,
    commandId: null, runId: "run", status: "streaming", text: "**Ready!** ", finishReason: null,
    createdAt: new Date(Date.now() + 1000).toISOString(), finalizedAt: null, parts: [],
  };
  owner.observe([{ ...message, text: "```js\nsecret.code();" }], true);
  await Promise.resolve(); expect(spoken).toEqual([]);
  owner.observe([{ ...message, status: "final", finalizedAt: new Date().toISOString(),
    text: "```js\nsecret.code();\n```\nHere is [the report](https://example.com/report)." }], true);
  await vi.waitFor(() => expect(spoken).toEqual(["Here is the report."]));
});

it("does not let a stopped cold warm-up block speech for a later response", async () => {
  const spoken: string[] = [];
  const owner = new ResponseSpeech(message => { spoken.push(message.text); }, async message => {
    if (message.messageId === "cold") await new Promise<void>(() => undefined);
  });
  const reply = (id: string): CanonicalConversationMessage => ({
    messageId: id, conversationId: "chat", messageOrdinal: "1", role: "assistant", authorDeviceId: null,
    commandId: null, runId: id, status: "streaming", text: `${id}! `, finishReason: null,
    createdAt: new Date(Date.now() + 1000).toISOString(), finalizedAt: null, parts: [],
  });
  owner.observe([reply("cold")], true);
  owner.stop();
  owner.observe([reply("later")], true);
  await vi.waitFor(() => expect(spoken).toEqual(["later!"]));
});

it("renders the next clause of a reply once its current clause starts playing, and cancels it on stop", async () => {
  const spoken: string[] = []; const preloaded: Array<{ text: string; signal: AbortSignal }> = [];
  let release!: () => void;
  const owner = new ResponseSpeech(async message => {
    spoken.push(message.text); await new Promise<void>(resolve => { release = resolve; });
  }, undefined, (message, signal) => preloaded.push({ text: message.text, signal }));
  const message: CanonicalConversationMessage = {
    messageId: "prefetch", conversationId: "chat", messageOrdinal: "1", role: "assistant", authorDeviceId: null,
    commandId: null, runId: "run", status: "streaming", text: "First sentence. Second sentence. Tail", finishReason: null,
    createdAt: new Date(Date.now() + 1000).toISOString(), finalizedAt: null, parts: [],
  };
  owner.observe([message], true);
  await vi.waitFor(() => expect(spoken).toEqual(["First sentence."]));
  expect(preloaded).toEqual([]); // nothing renders ahead before playback starts
  owner.playbackStarted({ messageId: "prefetch", text: "First sentence." } as Parameters<ResponseSpeech["playbackStarted"]>[0]);
  owner.playbackStarted({ messageId: "prefetch", text: "First sentence." } as Parameters<ResponseSpeech["playbackStarted"]>[0]);
  expect(preloaded.map(entry => entry.text)).toEqual(["Second sentence."]);
  owner.stop();
  expect(preloaded[0]!.signal.aborted).toBe(true);
  release();
});

it("a render that fails for one reply does not stop a later reply from playing", async () => {
  const spoken: string[] = [];
  const owner = new ResponseSpeech(async message => {
    if (message.text.startsWith("Broken")) throw new Error("render failed");
    spoken.push(message.text);
  });
  const finished = (id: string, text: string): CanonicalConversationMessage => ({
    messageId: id, conversationId: "chat", messageOrdinal: "1", role: "assistant", authorDeviceId: null,
    commandId: null, runId: id, status: "final", text, finishReason: "stop",
    createdAt: new Date(Date.now() + 1000).toISOString(), finalizedAt: new Date(Date.now() + 1000).toISOString(), parts: [],
  });
  owner.observe([finished("broken", "Broken reply."), finished("good", "Good reply.")], true);
  await vi.waitFor(() => expect(spoken).toEqual(["Good reply."]));
});

it("skips only a clause whose playback fails, so the reply's later clauses still play", async () => {
  const spoken: string[] = [];
  const owner = new ResponseSpeech(async message => {
    if (message.text.startsWith("Two")) throw new Error("clip failed");
    spoken.push(message.text);
  });
  const finished: CanonicalConversationMessage = {
    messageId: "three", conversationId: "chat", messageOrdinal: "1", role: "assistant", authorDeviceId: null,
    commandId: null, runId: "three", status: "final", text: "One. Two. Three.", finishReason: "stop",
    createdAt: new Date(Date.now() + 1000).toISOString(), finalizedAt: new Date(Date.now() + 1000).toISOString(), parts: [],
  };
  owner.observe([finished], true);
  await vi.waitFor(() => expect(spoken).toEqual(["One.", "Three."]));
});

it.each([
  ["Saved to C:\\Users\\sam\\Documents\\plan.txt and /home/sam/notes.md today.", "Saved to plan.txt and notes.md today."],
  ["Great news! 🎉👍🏽", "Great news!"],
  ["It is worth $500B, up from 1.8T.", "It is worth 500 billion dollars, up from 1.8 trillion."],
  ["Choose and/or 3/4 at 5 KB.", "Choose and/or 3/4 at 5 KB."],
])("says %j the way a person would", (text, spoken) => expect(spokenText(text)).toBe(spoken));
