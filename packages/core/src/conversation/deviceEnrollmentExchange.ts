import { createDeviceEnrollmentRequest, verifyDeviceEnrollmentRequest, verifyDeviceEnrollmentResult } from "./deviceEnrollment.js";
import type { DeviceSigningIdentity } from "./deviceIdentity.js";
import type { ConversationDeviceEnrollmentRequest, ConversationDeviceEnrollmentResult } from "./protocol.js";

export interface DeviceEnrollmentTransport {
  waitForConversationTarget(targetDeviceId: string, timeoutMs?: number): Promise<void>;
  sendConversationDeviceEnrollmentRequest(message: ConversationDeviceEnrollmentRequest): Promise<void>;
}

/** A computer of the account that accepted this device's signed enrollment. */
export interface EnrolledComputer {
  hostDeviceId: string;
  hostSigningPublicKey: JsonWebKey;
  authorityEpoch: string;
  enrollmentEpoch: string;
  hostEpoch: string;
  workspaceProtocolVersions: string[];
}

interface PendingExchange {
  requestId: string;
  resolve(value: EnrolledComputer): void;
  reject(error: Error): void;
  timeout: ReturnType<typeof setTimeout>;
}

/**
 * The signed enrollment exchange a device runs with each other computer of its
 * account, so both hold the other's key first-hand. Used
 * by desktops and phones alike. One exchange per computer is in flight at a
 * time; OpenRTC owns the route, and a failure is not retried here.
 */
export class DeviceEnrollmentExchange {
  private readonly enrolled = new Map<string, EnrolledComputer>();
  private readonly inFlight = new Map<string, Promise<EnrolledComputer>>();
  private readonly pending = new Map<string, PendingExchange>();

  constructor(private readonly options: {
    identity: DeviceSigningIdentity;
    transport: DeviceEnrollmentTransport;
    timeoutMs?: number;
  }) {}

  get(hostDeviceId: string): EnrolledComputer | undefined {
    return this.enrolled.get(hostDeviceId);
  }

  /** The exchange with this computer that has not answered yet. */
  running(hostDeviceId: string): Promise<EnrolledComputer> | undefined {
    return this.inFlight.get(hostDeviceId);
  }

  ensure(hostDeviceId: string): Promise<EnrolledComputer> {
    const existing = this.enrolled.get(hostDeviceId);
    if (existing) return Promise.resolve(existing);
    let running = this.inFlight.get(hostDeviceId);
    if (!running) {
      running = this.exchange(hostDeviceId).finally(() => this.inFlight.delete(hostDeviceId));
      this.inFlight.set(hostDeviceId, running);
    }
    return running;
  }

  /** True when the result answers a request this exchange sent. */
  receive(message: ConversationDeviceEnrollmentResult): boolean {
    const pending = this.pending.get(message.senderDeviceId);
    if (!pending || message.targetDeviceId !== this.options.identity.deviceId) return false;
    void this.finish(message.senderDeviceId, pending, message);
    return true;
  }

  close(): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(new Error("Device enrollment stopped."));
    }
    this.pending.clear();
    this.enrolled.clear();
  }

  private async exchange(hostDeviceId: string): Promise<EnrolledComputer> {
    await this.options.transport.waitForConversationTarget(hostDeviceId, 10_000);
    const signed = await createDeviceEnrollmentRequest(this.options.identity, hostDeviceId);
    const request = await verifyDeviceEnrollmentRequest(signed, {
      expectedSenderDeviceId: this.options.identity.deviceId,
      expectedTargetDeviceId: hostDeviceId,
    });
    const completion = new Promise<EnrolledComputer>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(hostDeviceId);
        reject(new Error("The other computer did not finish secure enrollment."));
      }, this.options.timeoutMs ?? 30_000);
      this.pending.set(hostDeviceId, { requestId: request.requestId, resolve, reject, timeout });
    });
    try {
      await this.options.transport.sendConversationDeviceEnrollmentRequest({
        senderDeviceId: this.options.identity.deviceId,
        targetDeviceId: hostDeviceId,
        request: signed,
      });
    } catch (error) {
      clearTimeout(this.pending.get(hostDeviceId)?.timeout);
      this.pending.delete(hostDeviceId);
      throw error;
    }
    return completion;
  }

  private async finish(hostDeviceId: string, pending: PendingExchange, message: ConversationDeviceEnrollmentResult): Promise<void> {
    try {
      const result = await verifyDeviceEnrollmentResult(message.result, {
        expectedRequestId: pending.requestId,
        expectedSenderDeviceId: hostDeviceId,
        expectedTargetDeviceId: this.options.identity.deviceId,
      });
      if (!result.accepted) throw new Error(result.message);
      if (!result.harnessAuthorityEpoch) throw new Error("The other computer did not publish a Hermes authority epoch.");
      if (!result.enrollmentEpoch || !result.hostEpoch || !result.workspaceProtocolVersions) {
        throw new Error("The other computer did not publish synchronized conversation access.");
      }
      const enrolled: EnrolledComputer = {
        hostDeviceId,
        hostSigningPublicKey: result.hostSigningPublicKey,
        authorityEpoch: result.harnessAuthorityEpoch,
        enrollmentEpoch: result.enrollmentEpoch,
        hostEpoch: result.hostEpoch,
        workspaceProtocolVersions: result.workspaceProtocolVersions,
      };
      this.enrolled.set(hostDeviceId, enrolled);
      pending.resolve(enrolled);
    } catch (error) {
      pending.reject(error instanceof Error ? error : new Error(String(error)));
    } finally {
      clearTimeout(pending.timeout);
      this.pending.delete(hostDeviceId);
    }
  }
}
