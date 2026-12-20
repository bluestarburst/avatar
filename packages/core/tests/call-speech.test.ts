import { describe, expect, it, vi } from "vitest";
import { CallSpeechChannel } from "../src/conversation/callSpeechChannel.js";
import { encodeCallSpeechPcm, type CallSpeechFrame } from "../src/conversation/callSpeech.js";
import { MessageSpeechReceiver, type MessageSpeechContext } from "../src/conversation/messageSpeechTransfer.js";
import type { MessageSpeechDelivery, MessageSpeechRequest } from "../src/conversation/workspaceProtocol.js";

const callA = "11111111-1111-4111-8111-111111111111";
const callB = "22222222-2222-4222-8222-222222222222";
const digest = "a".repeat(64);

function start(callId: string, requestId: string, sequence = 0): CallSpeechFrame {
  return {
    type: "start", sequence, callId, requestId, messageId: "reply", conversationId: "chat",
    accountId: "account", hostEpoch: "epoch", textDigest: digest, sampleRate: 24000, channels: 1,
  };
}
function pcm(callId: string, requestId: string, sequence: number, sample = 1000): CallSpeechFrame {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setInt16(0, sample, true);
  new DataView(bytes.buffer).setInt16(2, sample, true);
  return { type: "pcm", sequence, callId, requestId, messageId: "reply", pcm: encodeCallSpeechPcm(bytes) };
}

describe("call speech channel", () => {
  it("keeps only four frames in flight until the phone receipts one", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const played: number[] = [];
    let held = 0;
    const client = new CallSpeechChannel(async (_peer, value) => { await host.accept("phone", value); }, async (_peer, frame) => {
      if (frame.type === "pcm" || frame.type === "start") played.push(frame.sequence);
      held += 1;
      if (held <= 4) await gate;
    }, 500);
    const host = new CallSpeechChannel(async (_peer, value) => { await client.accept("desktop", value); }, async () => {}, 500);
    const frames = [start(callA, "request"), pcm(callA, "request", 1), pcm(callA, "request", 2), pcm(callA, "request", 3), pcm(callA, "request", 4)];
    const sends = frames.map(frame => host.sendFrame("phone", frame));
    await vi.waitFor(() => expect(played).toEqual([0, 1, 2, 3]));
    let fifth = false;
    void sends[4]!.then(() => { fifth = true; });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(fifth).toBe(false);
    release();
    await Promise.all(sends);
    expect(played).toEqual([0, 1, 2, 3, 4]);
    host.close(); client.close();
  });

  it("drops a stale call, a repeated sequence, and a turn that already ended", async () => {
    const played: string[] = [];
    const client = new CallSpeechChannel(async (_peer, value) => { await host.accept("phone", value); }, async (_peer, frame) => {
      played.push(`${frame.type}:${frame.callId}:${frame.sequence}`);
    });
    const host = new CallSpeechChannel(async (_peer, value) => { await client.accept("desktop", value); }, async () => {});
    await host.sendFrame("phone", start(callA, "one"));
    await host.sendFrame("phone", pcm(callA, "one", 1));
    await host.sendFrame("phone", pcm(callA, "one", 1));
    await host.sendFrame("phone", { type: "end", sequence: 2, callId: callA, requestId: "one", messageId: "reply" });
    await host.sendFrame("phone", pcm(callA, "one", 3));
    await host.sendFrame("phone", start(callB, "two"));
    await host.sendFrame("phone", pcm(callA, "one", 1));
    expect(played).toEqual([
      `start:${callA}:0`, `pcm:${callA}:1`, `end:${callA}:2`, `start:${callB}:0`,
    ]);
    host.close(); client.close();
  });

  it("rejects a skipped sequence instead of playing it early", async () => {
    const client = new CallSpeechChannel(async (_peer, value) => { await host.accept("phone", value); }, async () => {});
    const host = new CallSpeechChannel(async (_peer, value) => { await client.accept("desktop", value); }, async () => {}, 200);
    await host.sendFrame("phone", start(callA, "one"));
    await expect(host.sendFrame("phone", pcm(callA, "one", 2))).rejects.toThrow(/sequence/);
    host.close(); client.close();
  });
});

describe("call speech receiver", () => {
  const context: MessageSpeechContext = {
    accountId: "account", hostDeviceId: "host", hostEpoch: "epoch",
    request: { conversationId: "chat", messageId: "reply", model: "pocket", speed: 1, textDigest: digest },
  };

  function open() {
    const requests: MessageSpeechRequest[] = [];
    const deliveries: Array<(value: MessageSpeechDelivery) => void> = [];
    const speech = new MessageSpeechReceiver(async () => context, request => {
      requests.push(request);
      return new Promise(resolve => { deliveries.push(resolve); });
    }, async () => undefined);
    return { speech, requests, deliveries };
  }

  it("plays the first chunk before the clause ends, keeps order, drops a stale frame, and the next clause still plays", async () => {
    const { speech, requests, deliveries } = open();
    const heard: number[] = [];
    const first = speech.stream("reply", "pocket", 1, new AbortController().signal, undefined, callA, pcmBytes => {
      heard.push(new DataView(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength).getInt16(0, true));
    });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const request = requests[0]!;
    await speech.acceptCallFrame(start(callA, request.requestId), "host");
    await speech.acceptCallFrame(pcm(callA, request.requestId, 1, 1000), "host");
    expect(heard).toEqual([1000]);
    await speech.acceptCallFrame(pcm(callA, request.requestId, 1, 50), "host");
    await speech.acceptCallFrame(pcm(callB, request.requestId, 2, 50), "host");
    expect(heard).toEqual([1000]);
    await speech.acceptCallFrame(pcm(callA, request.requestId, 2, 2000), "host");
    expect(heard).toEqual([1000, 2000]);
    await speech.acceptCallFrame({ type: "error", sequence: 3, callId: callA, requestId: request.requestId, messageId: "reply", message: "Speech stopped." }, "host");
    await expect(first).rejects.toThrow("Call speech failed.");

    const secondHeard: number[] = [];
    const second = speech.stream("reply", "pocket", 1, new AbortController().signal, undefined, callA, pcmBytes => {
      secondHeard.push(new DataView(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength).getInt16(0, true));
    });
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    const next = requests[1]!;
    await speech.acceptCallFrame(start(callA, next.requestId), "host");
    await speech.acceptCallFrame(pcm(callA, next.requestId, 1, 3000), "host");
    deliveries[1]!({ streamed: true });
    await expect(second).resolves.toBe("pcm");
    expect(secondHeard).toEqual([3000]);
    speech.close();
  });

  it("rejects a start frame that does not match the speech request", async () => {
    const { speech, requests } = open();
    const work = speech.stream("reply", "pocket", 1, new AbortController().signal, undefined, callA, () => undefined);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await expect(speech.acceptCallFrame({ ...start(callA, requests[0]!.requestId), accountId: "other" }, "host")).rejects.toThrow(/mismatched/);
    work.catch(() => undefined);
    speech.close();
  });
});
