import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { describe, expect, it } from "vitest";
import { OpenClawHarnessAdapter } from "../src/openClawAdapter.js";
import type { CommandRunner } from "../src/commandRunner.js";

describe("OpenClaw HarnessAdapter", () => {
  it("requires trusted absolute executable paths", () => {
    expect(() => new OpenClawHarnessAdapter({ command: "openclaw" }))
      .toThrow("absolute");
  });

  it("configures Fabric at Gateway scope and normalizes ACP stream and approval events", async () => {
    const commands: string[][] = [];
    const runner: CommandRunner = async (_command, args) => {
      commands.push(args);
      return {
        exitCode: 0,
        stdout: args[0] === "--version" ? "OpenClaw 2026.7.1\n" : "{}\n",
        stderr: "",
      };
    };
    const fake = fakeOpenClawProcess();
    const adapter = new OpenClawHarnessAdapter({
      command: "/trusted/openclaw",
      commandRunner: runner,
      spawnProcess: () => fake.child,
    });
    await adapter.configureToolBroker({
      kind: "stdio",
      command: "/trusted/fabric",
      args: ["mcp", "--transport", "stdio", "--daemon-address", "127.0.0.1:7338"],
    });
    expect(commands).toContainEqual(["mcp", "reload"]);
    expect(commands.find((args) => args[0] === "mcp" && args[1] === "set")?.[2]).toBe("fabric");

    await adapter.start();
    const sessionId = await adapter.createSession({ metadata: { product: "assistant" } });
    expect(sessionId).toBe("openclaw-session-1");

    const iterator = adapter.prompt(
      sessionId,
      { requestId: "command-1", text: "search locally" },
      new AbortController().signal,
    )[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({
      value: { kind: "message", text: "OpenClaw reply" },
    });
    const permission = await iterator.next();
    expect(permission.value).toMatchObject({
      kind: "permission",
      requestId: "command-1",
      sessionId,
    });
    if (!permission.value || permission.value.kind !== "permission") {
      throw new Error("expected permission event");
    }
    await adapter.respondToPermission(permission.value.permissionRequestId, {
      outcome: "selected",
      optionId: "allow-once",
    });
    await expect(iterator.next()).resolves.toMatchObject({
      value: { kind: "complete", text: "OpenClaw reply" },
    });
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
    expect(fake.received).toContainEqual(expect.objectContaining({
      id: 99,
      result: { outcome: { outcome: "selected", optionId: "allow-once" } },
    }));
    await adapter.stop();
  });

  it("tears down the ACP child when initialization fails", async () => {
    const fake = fakeOpenClawProcess({ initializeError: "unsupported ACP version" });
    const adapter = new OpenClawHarnessAdapter({
      command: "/trusted/openclaw",
      commandRunner: async () => ({ exitCode: 0, stdout: "OpenClaw 2026.7.1\n", stderr: "" }),
      spawnProcess: () => fake.child,
    });
    await adapter.configureToolBroker({
      kind: "stdio",
      command: "/trusted/fabric",
      args: ["mcp", "--transport", "stdio"],
    });

    await expect(adapter.start()).rejects.toThrow("unsupported ACP version");
    expect(fake.wasKilled()).toBe(true);
    await expect(adapter.diagnostics()).resolves.toMatchObject({ running: false });
  });
});

function fakeOpenClawProcess(options: { initializeError?: string } = {}): {
  child: ChildProcessWithoutNullStreams;
  received: Array<Record<string, unknown>>;
  wasKilled(): boolean;
} {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const emitter = new EventEmitter();
  const received: Array<Record<string, unknown>> = [];
  let promptRpcId: number | undefined;
  let killed = false;
  stdin.setEncoding("utf8");
  let buffer = "";
  stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) handle(JSON.parse(line) as Record<string, unknown>);
      newline = buffer.indexOf("\n");
    }
  });
  function send(message: Record<string, unknown>) {
    stdout.write(`${JSON.stringify(message)}\n`);
  }
  function handle(message: Record<string, unknown>) {
    received.push(message);
    const method = message.method;
    const id = message.id as number | undefined;
    if (method === "initialize") {
      if (options.initializeError) {
        send({ jsonrpc: "2.0", id, error: { code: -32602, message: options.initializeError } });
      } else {
        send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentInfo: { version: "2026.7.1" } } });
      }
    } else if (method === "session/new") {
      send({ jsonrpc: "2.0", id, result: { sessionId: "openclaw-session-1" } });
    } else if (method === "session/load") {
      send({ jsonrpc: "2.0", id, result: {} });
    } else if (method === "session/prompt") {
      promptRpcId = id;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "openclaw-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "OpenClaw reply" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: 99,
        method: "session/request_permission",
        params: {
          sessionId: "openclaw-session-1",
          options: [{ optionId: "allow-once", kind: "allow_once" }],
        },
      });
    } else if (id === 99 && promptRpcId !== undefined) {
      send({ jsonrpc: "2.0", id: promptRpcId, result: { stopReason: "end_turn" } });
    }
  }
  const child = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    pid: 4242,
    get killed() { return killed; },
    kill() {
      killed = true;
      emitter.emit("exit", 0, null);
      return true;
    },
  }) as unknown as ChildProcessWithoutNullStreams;
  return { child, received, wasKilled: () => killed };
}
