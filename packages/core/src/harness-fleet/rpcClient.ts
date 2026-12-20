import {
  harnessCommandEnvelopeSchema,
  type HarnessCommand,
  type HarnessCommandEnvelope,
  type HarnessResultEnvelope,
  type HarnessWireMessage,
} from "./protocol.js";

export interface HarnessRpcRoute {
  localDeviceId: string;
  targetDeviceId: string;
  harnessId: string;
  authorityEpoch: string;
}

export interface HarnessRpcClientOptions {
  send(message: HarnessCommandEnvelope): Promise<void>;
  now?: () => Date;
  id?: () => string;
  timeoutMs?: number;
}

export class HarnessRpcError extends Error {
  constructor(
    message: string,
    readonly result?: HarnessResultEnvelope,
  ) {
    super(message);
    this.name = "HarnessRpcError";
  }
}

/** One request/response lane over the existing Assistant harness channel. */
export class HarnessRpcClient {
  private readonly pending = new Map<string, {
    envelope: HarnessCommandEnvelope;
    resolve: (result: HarnessResultEnvelope) => void;
    reject: (error: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
  }>();
  private readonly now: () => Date;
  private readonly id: () => string;
  private readonly timeoutMs: number;
  /** Epochs a host reported in a stale_authority rejection, keyed by host and harness. */
  private readonly adoptedEpochs = new Map<string, string>();

  constructor(private readonly options: HarnessRpcClientOptions) {
    this.now = options.now ?? (() => new Date());
    this.id = options.id ?? (() => crypto.randomUUID());
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  async request(
    route: HarnessRpcRoute,
    input: Record<string, unknown> & { action: HarnessCommand["action"] },
    operationId?: string,
    timeoutMsOverride?: number,
  ): Promise<HarnessResultEnvelope> {
    const key = `${route.targetDeviceId}|${route.harnessId}`;
    const adopted = this.adoptedEpochs.get(key);
    const current = adopted ? { ...route, authorityEpoch: adopted } : route;
    try {
      return await this.requestOnce(current, input, operationId, timeoutMsOverride);
    } catch (error) {
      const result = error instanceof HarnessRpcError ? error.result : undefined;
      if (result?.status !== "rejected" || result.error?.code !== "stale_authority"
        || result.authorityEpoch === current.authorityEpoch) throw error;
      // The host did not run the command; resend it once under the host's epoch.
      this.adoptedEpochs.set(key, result.authorityEpoch);
      return this.requestOnce({ ...route, authorityEpoch: result.authorityEpoch }, input, operationId, timeoutMsOverride);
    }
  }

  private async requestOnce(
    route: HarnessRpcRoute,
    input: Record<string, unknown> & { action: HarnessCommand["action"] },
    operationId?: string,
    timeoutMsOverride?: number,
  ): Promise<HarnessResultEnvelope> {
    const now = this.now();
    const effectiveTimeoutMs = timeoutMsOverride ?? this.timeoutMs;
    const commandId = operationId ?? `rpc-${this.id()}`;
    const envelope = harnessCommandEnvelopeSchema.parse({
      protocolVersion: 1,
      type: "command",
      messageId: `message-${this.id()}`,
      senderDeviceId: route.localDeviceId,
      targetDeviceId: route.targetDeviceId,
      harnessId: route.harnessId,
      authorityEpoch: route.authorityEpoch,
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + effectiveTimeoutMs).toISOString(),
      command: {
        ...input,
        commandId,
        expectedAuthorityEpoch: route.authorityEpoch,
      },
    });
    if (this.pending.has(commandId)) throw new HarnessRpcError("Harness operation is already in flight.");
    const completion = new Promise<HarnessResultEnvelope>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(commandId);
        reject(new HarnessRpcError("Remote Hermes management request timed out."));
      }, effectiveTimeoutMs);
      this.pending.set(commandId, { envelope, resolve, reject, timeout });
    });
    try {
      await this.options.send(envelope);
    } catch (error) {
      this.reject(commandId, error instanceof Error ? error : new Error(String(error)));
    }
    return completion;
  }

  receive(message: HarnessWireMessage): boolean {
    if (message.type !== "result") return false;
    const pending = this.pending.get(message.commandId);
    if (!pending) return false;
    const command = pending.envelope;
    // Only the targeted host's stale_authority rejection may carry another epoch.
    const staleAuthority = message.status === "rejected" && message.error?.code === "stale_authority";
    if (
      message.senderDeviceId !== command.targetDeviceId
      || message.targetDeviceId !== command.senderDeviceId
      || message.harnessId !== command.harnessId
      || (message.authorityEpoch !== command.authorityEpoch && !staleAuthority)
      || message.action !== command.command.action
    ) {
      this.reject(message.commandId, new HarnessRpcError("Remote Hermes result did not match its exact route."));
      return true;
    }
    clearTimeout(pending.timeout);
    this.pending.delete(message.commandId);
    if (message.status !== "completed") {
      pending.reject(new HarnessRpcError(message.error?.message ?? "Remote Hermes management failed.", message));
    } else {
      pending.resolve(message);
    }
    return true;
  }

  close(reason = "Harness RPC client stopped."): void {
    for (const commandId of [...this.pending.keys()]) {
      this.reject(commandId, new HarnessRpcError(reason));
    }
  }

  private reject(commandId: string, error: Error): void {
    const pending = this.pending.get(commandId);
    if (!pending) return;
    clearTimeout(pending.timeout);
    this.pending.delete(commandId);
    pending.reject(error);
  }
}
