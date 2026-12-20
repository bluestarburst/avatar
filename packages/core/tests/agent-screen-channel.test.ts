import { describe, expect, it, vi } from "vitest";
import { AgentScreenChannel } from "../src/conversation/agentScreenChannel.js";

const frame = { conversationId: "chat", runId: "run", captureId: "capture", dataUrl: `data:image/png;base64,${"A".repeat(100_000)}` };

describe("protected capture channel", () => {
  it("reassembles bounded messages before acknowledging the actual receiver", async () => {
    const received = vi.fn(async () => {});
    const chunks: unknown[] = [];
    const host = new AgentScreenChannel(async (peer, value) => {
      expect(peer).toBe("mobile"); chunks.push(value); await client.accept("host", value);
    }, async () => {});
    const client = new AgentScreenChannel(async (peer, value) => {
      expect(peer).toBe("host"); expect(received).toHaveBeenCalledOnce(); await host.accept("mobile", value);
    }, received);
    await host.sendFrame("mobile", frame);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => JSON.stringify(chunk).length < 24_000)).toBe(true);
    expect(received).toHaveBeenCalledExactlyOnceWith("host", frame);
    host.close(); client.close();
  });

  it("rejects delivery when the receiver callback fails", async () => {
    const host = new AgentScreenChannel((_, value) => client.accept("host", value), async () => {}, 100);
    const client = new AgentScreenChannel(async () => {}, async () => { throw new Error("Not authorized"); });
    await expect(host.sendFrame("mobile", frame)).rejects.toThrow("Not authorized");
    host.close(); client.close();
  });

  it("does not accept receipts from another peer", async () => {
    const host = new AgentScreenChannel(async (_, value: any) => {
      await host.accept("stranger", { type: "receipt", receiptId: value.receiptId, ...frame });
    }, async () => {}, 5);
    await expect(host.sendFrame("mobile", frame)).rejects.toThrow(/timed out/);
    host.close();
  });

  it("rejects a matching receipt ID with a different capture", async () => {
    const host = new AgentScreenChannel(async (_, value: any) => {
      await host.accept("mobile", { type: "receipt", receiptId: value.receiptId, ...frame, captureId: "wrong" });
    }, async () => {}, 100);
    await expect(host.sendFrame("mobile", frame)).rejects.toThrow(/does not match/);
    host.close();
  });

  it("rejects pending delivery on teardown", async () => {
    const sent = vi.fn(async () => {});
    const host = new AgentScreenChannel(sent, async () => {});
    const transfer = host.sendFrame("mobile", frame);
    const assertion = expect(transfer).rejects.toThrow(/closed/);
    host.close();
    await assertion;
    expect(sent).toHaveBeenCalledTimes(1);
  });
});
