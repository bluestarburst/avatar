import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { isAbsolute } from "node:path";
import { cwd as processCwd } from "node:process";
import type {
  HarnessAdapter,
  HarnessDiagnostics,
  HarnessEvent,
  HarnessInput,
  HarnessMetadata,
  HarnessSession,
  HarnessStatus,
  PermissionDecision,
  SessionId,
  SessionOptions,
  ToolBrokerConfiguration,
} from "./harnessAdapter.js";
import { nodeCommandRunner, type CommandRunner } from "./commandRunner.js";

const ACP_PROTOCOL_VERSION = 1;
const MAX_ACP_LINE_BYTES = 1_048_576;

export interface OpenClawAdapterOptions {
  /** Absolute path to the trusted OpenClaw executable. It is never run through a shell. */
  command: string;
  gatewayArgs?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  commandRunner?: CommandRunner;
  spawnProcess?: (
    command: string,
    args: string[],
    options: SpawnOptionsWithoutStdio,
  ) => ChildProcessWithoutNullStreams;
}

export class OpenClawHarnessAdapter implements HarnessAdapter {
  readonly metadata: HarnessMetadata = {
    id: "openclaw",
    name: "OpenClaw",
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
  };

  private readonly runner: CommandRunner;
  private readonly spawnProcess: NonNullable<OpenClawAdapterOptions["spawnProcess"]>;
  private child?: ChildProcessWithoutNullStreams;
  private peer?: AcpPeer;
  private initializeInfo?: Record<string, unknown>;
  private toolBroker?: ToolBrokerConfiguration;
  private sessions = new Map<string, HarnessSession>();
  private active = new Map<string, ActivePrompt>();
  private permissionRpcIds = new Map<string, number>();

  constructor(private readonly options: OpenClawAdapterOptions) {
    if (!isAbsolute(options.command)) {
      throw new Error("OpenClaw executable path must be absolute.");
    }
    this.runner = options.commandRunner ?? nodeCommandRunner;
    this.spawnProcess = options.spawnProcess ?? spawn;
  }

  async doctor(): Promise<HarnessStatus> {
    const result = await this.runner(this.options.command, ["--version"], {
      cwd: this.options.cwd,
      env: this.options.env,
      timeoutMs: 10_000,
    });
    const version = parseVersion(result.stdout || result.stderr);
    const installed = result.exitCode === 0;
    return {
      ready: installed && Boolean(this.toolBroker),
      installed,
      version,
      message: !installed
        ? "OpenClaw is not installed at the configured trusted path."
        : this.toolBroker
          ? "OpenClaw ACP and the Fabric Gateway MCP entry are configured."
          : "OpenClaw is installed; configure the Fabric MCP broker at Gateway scope.",
      missingSetup: [
        ...(!installed ? ["OpenClaw executable"] : []),
        ...(!this.toolBroker ? ["Gateway-level Fabric MCP broker"] : []),
      ],
    };
  }

  async diagnostics(): Promise<HarnessDiagnostics> {
    const status = await this.doctor();
    return {
      healthy: status.ready && Boolean(this.peer),
      running: Boolean(this.peer),
      recoverable: status.installed,
      details: {
        harness: "openclaw",
        version: status.version,
        gatewayArgs: [...(this.options.gatewayArgs ?? [])],
        toolBrokerConfigured: Boolean(this.toolBroker),
        initialized: this.initializeInfo ?? null,
      },
    };
  }

  async *install(signal: AbortSignal): AsyncIterable<HarnessEvent> {
    if (signal.aborted) throw signal.reason;
    yield {
      kind: "install",
      step: "openclaw",
      status: "info",
      message: "OpenClaw installation is user-managed; Assistant will only execute the configured trusted path.",
    };
    const status = await this.doctor();
    if (!status.installed) {
      yield { kind: "install", step: "openclaw", status: "error", message: status.message };
      return;
    }
    yield {
      kind: "install",
      step: "openclaw",
      status: "success",
      message: `OpenClaw ${status.version ?? "installed version"} is available.`,
    };
  }

  async configureToolBroker(configuration: ToolBrokerConfiguration): Promise<void> {
    if (configuration.kind !== "stdio" || !isAbsolute(configuration.command)) {
      throw new Error("OpenClaw requires an absolute stdio Fabric MCP proxy path.");
    }
    if (Object.keys(configuration.environmentSecretRefs ?? {}).length > 0) {
      throw new Error("Fabric MCP proxy secrets must remain in the OS credential store.");
    }
    const descriptor = JSON.stringify({
      transport: "stdio",
      command: configuration.command,
      args: [...configuration.args],
    });
    const configured = await this.runner(
      this.options.command,
      ["mcp", "set", "fabric", descriptor],
      { cwd: this.options.cwd, env: this.options.env },
    );
    if (configured.exitCode !== 0) {
      throw new Error(`OpenClaw could not configure Fabric: ${configured.stderr || configured.stdout}`);
    }
    const reloaded = await this.runner(
      this.options.command,
      ["mcp", "reload"],
      { cwd: this.options.cwd, env: this.options.env },
    );
    if (reloaded.exitCode !== 0) {
      throw new Error(`OpenClaw could not reload Gateway MCP configuration: ${reloaded.stderr || reloaded.stdout}`);
    }
    this.toolBroker = { ...configuration, args: [...configuration.args] };
  }

  async start(): Promise<void> {
    if (this.peer) return;
    if (!(await this.doctor()).ready) {
      throw new Error("OpenClaw and its Gateway-level Fabric MCP broker must be ready before start.");
    }
    const child = this.spawnProcess(
      this.options.command,
      ["acp", ...(this.options.gatewayArgs ?? [])],
      {
        cwd: this.options.cwd ?? processCwd(),
        env: {
          ...this.options.env,
          OPENCLAW_HIDE_BANNER: "1",
          OPENCLAW_SUPPRESS_NOTES: "1",
        },
        stdio: "pipe",
        shell: false,
      },
    );
    const peer = new AcpPeer(child);
    peer.onUpdate = (sessionId, update) => this.handleUpdate(sessionId, update);
    peer.onPermission = (rpcId, params) => this.handlePermission(rpcId, params);
    child.once("exit", () => {
      peer.close(new Error("OpenClaw ACP exited."));
      if (this.child === child) {
        this.child = undefined;
        this.peer = undefined;
        this.initializeInfo = undefined;
      }
    });
    this.child = child;
    this.peer = peer;
    try {
      this.initializeInfo = await peer.request<Record<string, unknown>>("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: {
          name: "openrtc-avatar",
          title: "Avatar",
          version: "0.0.0",
        },
      });
    } catch (error) {
      peer.close(error instanceof Error ? error : new Error(String(error)));
      if (!child.killed) child.kill("SIGTERM");
      if (this.child === child) {
        this.child = undefined;
        this.peer = undefined;
        this.initializeInfo = undefined;
      }
      throw error;
    }
  }

  async recover(): Promise<void> {
    await this.stop();
    await this.start();
    for (const session of this.sessions.values()) {
      await this.loadSession(session.sessionId);
    }
  }

  async listSessions(): Promise<HarnessSession[]> {
    return [...this.sessions.values()].map((session) => ({ ...session }));
  }

  async createSession(options: SessionOptions): Promise<SessionId> {
    const peer = this.requirePeer();
    const result = await peer.request<{ sessionId: string }>("session/new", {
      cwd: options.cwd ?? this.options.cwd ?? processCwd(),
      mcpServers: [],
    });
    const session: HarnessSession = {
      sessionId: result.sessionId,
      updatedAt: new Date().toISOString(),
      metadata: options.metadata ? { ...options.metadata } : undefined,
    };
    this.sessions.set(session.sessionId, session);
    return session.sessionId;
  }

  async loadSession(sessionId: SessionId): Promise<HarnessSession> {
    if (!sessionId.trim()) throw new Error("OpenClaw session id is required.");
    await this.requirePeer().request("session/load", {
      cwd: this.options.cwd ?? processCwd(),
      sessionId,
      // OpenClaw ACP does not accept per-session MCP injection. Fabric is configured above.
      mcpServers: [],
    });
    const session = this.sessions.get(sessionId) ?? { sessionId };
    this.sessions.set(sessionId, session);
    return { ...session };
  }

  async *prompt(
    sessionId: SessionId,
    input: HarnessInput,
    signal: AbortSignal,
  ): AsyncIterable<HarnessEvent> {
    signal.throwIfAborted();
    if (this.active.has(input.requestId)) throw new Error("OpenClaw request id is already active.");
    const queue = new EventQueue<HarnessEvent>();
    const active: ActivePrompt = { requestId: input.requestId, sessionId, queue, text: "" };
    this.active.set(input.requestId, active);
    const onAbort = () => void this.cancel(input.requestId);
    signal.addEventListener("abort", onAbort, { once: true });
    void this.requirePeer().request<{ stopReason?: string }>("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: input.text }],
    }, 10 * 60_000).then(() => {
      queue.push({
        kind: "complete",
        requestId: input.requestId,
        sessionId,
        text: active.text,
      });
      queue.end();
    }).catch((error) => queue.fail(error)).finally(() => {
      this.active.delete(input.requestId);
      signal.removeEventListener("abort", onAbort);
    });
    yield* queue;
  }

  async cancel(requestId: string): Promise<void> {
    const prompt = this.active.get(requestId);
    if (!prompt) return;
    this.requirePeer().notify("session/cancel", { sessionId: prompt.sessionId });
  }

  async respondToPermission(requestId: string, decision: PermissionDecision): Promise<void> {
    const rpcId = this.permissionRpcIds.get(requestId);
    if (rpcId === undefined) throw new Error("OpenClaw permission request is not pending.");
    this.permissionRpcIds.delete(requestId);
    this.requirePeer().respond(rpcId, {
      outcome: decision.outcome === "selected"
        ? { outcome: "selected", optionId: requireOptionId(decision.optionId) }
        : { outcome: "cancelled" },
    });
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.peer?.close(new Error("OpenClaw ACP stopped."));
    this.peer = undefined;
    this.child = undefined;
    this.initializeInfo = undefined;
    this.permissionRpcIds.clear();
    if (!child || child.killed) return;
    child.kill("SIGTERM");
  }

  private handleUpdate(sessionId: string, update: unknown): void {
    const prompt = [...this.active.values()].find((candidate) => candidate.sessionId === sessionId);
    if (!prompt) return;
    const kind = updateKind(update);
    const text = updateText(update);
    if (kind === "agent_message_chunk") prompt.text += text;
    prompt.queue.push(
      kind === "agent_message_chunk"
        ? { kind: "message", requestId: prompt.requestId, sessionId, text, payload: update }
        : kind === "thought_message_chunk"
          ? { kind: "thought", requestId: prompt.requestId, sessionId, text, payload: update }
          : kind.includes("tool")
            ? { kind: "tool", requestId: prompt.requestId, sessionId, payload: update }
            : { kind: "session", requestId: prompt.requestId, sessionId, payload: update },
    );
  }

  private handlePermission(rpcId: number, params: unknown): void {
    const sessionId = record(params)?.sessionId;
    if (typeof sessionId !== "string") {
      this.requirePeer().respond(rpcId, { outcome: { outcome: "cancelled" } });
      return;
    }
    const prompt = [...this.active.values()].find((candidate) => candidate.sessionId === sessionId);
    if (!prompt) {
      this.requirePeer().respond(rpcId, { outcome: { outcome: "cancelled" } });
      return;
    }
    const permissionRequestId = `${prompt.requestId}:${rpcId}`;
    this.permissionRpcIds.set(permissionRequestId, rpcId);
    prompt.queue.push({
      kind: "permission",
      requestId: prompt.requestId,
      sessionId,
      permissionRequestId,
      payload: params,
    });
  }

  private requirePeer(): AcpPeer {
    if (!this.peer) throw new Error("OpenClaw ACP is not started.");
    return this.peer;
  }
}

interface ActivePrompt {
  requestId: string;
  sessionId: string;
  queue: EventQueue<HarnessEvent>;
  text: string;
}

class AcpPeer {
  private readonly pending = new Map<number, {
    method: string;
    resolve(value: unknown): void;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private nextId = 1;
  private buffer = "";
  private closed = false;
  onUpdate?: (sessionId: string, update: unknown) => void;
  onPermission?: (rpcId: number, params: unknown) => void;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.receive(chunk));
  }

  request<T>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error("OpenClaw ACP is closed."));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`OpenClaw ACP request ${method} timed out.`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  respond(id: number, result: unknown): void {
    this.write({ jsonrpc: "2.0", id, result });
  }

  close(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    if (Buffer.byteLength(this.buffer, "utf8") > MAX_ACP_LINE_BYTES) {
      this.close(new Error("OpenClaw ACP frame exceeded the payload limit."));
      this.child.kill("SIGKILL");
      return;
    }
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) {
        let message: RpcMessage;
        try {
          message = JSON.parse(line) as RpcMessage;
        } catch {
          this.close(new Error("OpenClaw ACP emitted malformed JSON."));
          this.child.kill("SIGKILL");
          return;
        }
        this.handle(message);
      }
      newline = this.buffer.indexOf("\n");
    }
  }

  private handle(message: RpcMessage): void {
    if (typeof message.id === "number" && ("result" in message || "error" in message)) {
      const request = this.pending.get(message.id);
      if (!request) return;
      this.pending.delete(message.id);
      clearTimeout(request.timer);
      const error = record(message.error);
      if (error) request.reject(new Error(String(error.message ?? `${request.method} failed`)));
      else request.resolve(message.result);
      return;
    }
    if (message.method === "session/update") {
      const params = record(message.params);
      if (typeof params?.sessionId === "string" && "update" in params) {
        this.onUpdate?.(params.sessionId, params.update);
      }
    } else if (
      message.method === "session/request_permission"
      && typeof message.id === "number"
    ) {
      this.onPermission?.(message.id, message.params);
    }
  }

  private write(message: RpcMessage): void {
    if (this.closed) throw new Error("OpenClaw ACP is closed.");
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }
}

class EventQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private wake?: () => void;
  private ended = false;
  private error?: unknown;

  push(item: T): void {
    if (this.ended) return;
    this.items.push(item);
    this.wake?.();
  }
  end(): void {
    this.ended = true;
    this.wake?.();
  }
  fail(error: unknown): void {
    this.error = error;
    this.ended = true;
    this.wake?.();
  }
  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    while (!this.ended || this.items.length > 0) {
      if (this.items.length > 0) {
        yield this.items.shift()!;
        continue;
      }
      await new Promise<void>((resolve) => { this.wake = resolve; });
      this.wake = undefined;
    }
    if (this.error) throw this.error;
  }
}

interface RpcMessage {
  jsonrpc: "2.0";
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}
function updateKind(update: unknown): string {
  const value = record(update);
  return typeof value?.sessionUpdate === "string"
    ? value.sessionUpdate
    : typeof value?.type === "string" ? value.type : "session_update";
}
function updateText(update: unknown): string {
  const content = record(record(update)?.content);
  return typeof content?.text === "string" ? content.text : "";
}
function requireOptionId(value: string | undefined): string {
  if (!value?.trim()) throw new Error("Selected permission decision requires an option id.");
  return value;
}
function parseVersion(output: string): string | undefined {
  return output.match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/)?.[1];
}
