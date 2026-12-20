import { beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));

const delta = { conversationId: "c1", streamSequence: 7, text: "hello", emittedAt: "2026-12-05T20:30:00.250Z" };

async function load() {
  vi.resetModules();
  return (await import("../src/dispatchTrace.js")).traceStreamDelta;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("peer stream cadence trace", () => {
  beforeEach(() => { native.invoke.mockReset(); });

  it("stops calling native once tracing is reported off", async () => {
    native.invoke.mockResolvedValue(false);
    const trace = await load();
    trace("stream.publish", delta);
    await settle();
    trace("stream.publish", delta);
    trace("stream.receive", delta);
    expect(native.invoke).toHaveBeenCalledTimes(1);
  });

  it("sends exactly one line per delta while tracing is on, with no message text", async () => {
    native.invoke.mockResolvedValue(true);
    const trace = await load();
    trace("stream.publish", delta);
    trace("stream.receive", delta);
    trace("stream.render", { ...delta, text: null });
    const [publish, receive, render] = native.invoke.mock.calls.map(([, args]) => args as { stage: string; detail: string });
    expect(native.invoke).toHaveBeenCalledTimes(3);
    expect(native.invoke.mock.calls.every(([command]) => command === "assistant_desktop_dispatch_trace")).toBe(true);
    expect(publish.stage).toBe("stream.publish");
    expect(publish.detail).toMatch(/^conv=c1 seq=7 chars=5 at=\d+$/);
    expect(receive.detail).toMatch(/^conv=c1 seq=7 chars=5 emittedAt=1796502600250 at=\d+$/);
    expect(render.detail).toMatch(/^conv=c1 seq=7 chars=0 at=\d+$/);
    expect(JSON.stringify(native.invoke.mock.calls)).not.toContain("hello");
  });

  it("treats an unavailable command as tracing off", async () => {
    native.invoke.mockImplementation(async () => { throw new Error("not allowed"); });
    const trace = await load();
    trace("stream.receive", delta);
    await settle();
    trace("stream.receive", delta);
    expect(native.invoke).toHaveBeenCalledTimes(1);
  });
});
