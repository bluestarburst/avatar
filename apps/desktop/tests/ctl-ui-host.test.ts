import { describe, expect, it, vi } from "vitest";
import { listCtlUiActions, runCtlUiRequest, serveCtlUi, type CtlUiHost, type CtlUiRequest } from "../src/ctlUiHost.js";

class Store {
  saved: unknown[] = [];
  async putModelConfig(config: unknown) { this.saved.push(config); }
  async modelConfigs() { return this.saved; }
}

function host(overrides: Partial<CtlUiHost> = {}): CtlUiHost {
  const store = new Store();
  return {
    state: () => ({ status: "ready", missing: undefined }),
    actions: () => ({ "prompt.send": { describe: "Send", run: args => ({ echoed: args }) } }),
    bridge: { nativeHermesStatus: async (force: boolean) => ({ force }), VERSION: "1" },
    replica: () => store,
    invoke: async (command, args) => ({ command, args }),
    replicaChanged: vi.fn(),
    ...overrides,
  };
}

describe("avatar ui host", () => {
  it("runs named actions, bridge exports, replica methods and raw commands", async () => {
    const target = host();
    const call = (action: string, args?: unknown) => runCtlUiRequest(target, { id: "1", kind: "call", action, args });
    expect(await call("prompt.send", { text: "hi" })).toEqual({ echoed: { text: "hi" } });
    expect(await call("bridge.nativeHermesStatus", [true])).toEqual({ force: true });
    await call("replica.putModelConfig", [{ configId: "default" }]);
    expect(target.replicaChanged).toHaveBeenCalledTimes(1);
    expect(await call("replica.modelConfigs")).toEqual([{ configId: "default" }]);
    expect(await call("invoke.assistant_desktop_vram_budget", { percent: 80 })).toEqual({ command: "assistant_desktop_vram_budget", args: { percent: 80 } });
    await expect(call("bridge.VERSION")).rejects.toThrow("Unknown Avatar action bridge.VERSION");
    await expect(call("replica.missing")).rejects.toThrow("Unknown Avatar action");
  });

  it("returns JSON-safe state and lists every action", async () => {
    const target = host();
    expect(await runCtlUiRequest(target, { id: "1", kind: "state" })).toEqual({ status: "ready" });
    const listed = listCtlUiActions(target);
    expect(Object.keys(listed)).toEqual(expect.arrayContaining(["prompt.send", "bridge.nativeHermesStatus", "replica.putModelConfig", "replica.modelConfigs", "invoke.<command>"]));
    expect(listed).not.toHaveProperty("bridge.VERSION");
    expect(listed).not.toHaveProperty("replica.constructor");
  });

  it("says when replicated settings are not open", async () => {
    await expect(runCtlUiRequest(host({ replica: () => undefined }), { id: "1", kind: "call", action: "replica.modelConfigs" }))
      .rejects.toThrow("Replicated settings are not open yet");
  });

  it("answers each request, including failures, and stops listening", async () => {
    let deliver: (request: CtlUiRequest) => void = () => undefined;
    const unlisten = vi.fn();
    const replies: unknown[][] = [];
    const stop = serveCtlUi({
      host: () => host(),
      listen: async handler => { deliver = handler; return unlisten; },
      reply: async (...args) => { replies.push(args); },
    });
    await Promise.resolve();
    deliver({ id: "a", kind: "call", action: "prompt.send", args: 1 });
    deliver({ id: "b", kind: "call", action: "nope" });
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    expect(replies).toContainEqual(["a", { echoed: 1 }]);
    expect(replies.find(reply => reply[0] === "b")?.[2]).toMatch(/Unknown Avatar action nope/);
    stop();
    expect(unlisten).toHaveBeenCalled();
  });
});
