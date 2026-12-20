import type { HermesFeatureStatus } from "@assistant/adapters";
import type { HostVoiceStatusEvidence, VoiceActivityState } from "@assistant/core/presentation";
import type { NativeHermesGatewayEvent } from "./tauriBridge.js";

export interface HermesVoiceProjectionFeed {
  getSnapshot(): HostVoiceStatusEvidence;
  subscribe(listener: () => void): () => void;
  applyGatewayEvent(event: NativeHermesGatewayEvent, activeCaptureSessionId?: string): void;
  applyFeatureStatuses(statuses: readonly HermesFeatureStatus[]): void;
  clearCaptureEvidence(sessionId: string): void;
}

/** Receives evidence from the shell's existing owners; performs no capture or Gateway I/O. */
export function createHermesVoiceProjection(): HermesVoiceProjectionFeed {
  let snapshot: HostVoiceStatusEvidence = {};
  const listeners = new Set<() => void>();
  let evidenceSessionId: string | undefined;
  const update = (next: HostVoiceStatusEvidence) => {
    if (JSON.stringify(next) === JSON.stringify(snapshot)) return;
    snapshot = next;
    for (const listener of [...listeners]) {
      // A presentation observer must not interrupt the existing Gateway owner.
      try { listener(); } catch { /* Observer failures are isolated. */ }
    }
  };
  return {
    getSnapshot: () => ({ ...snapshot }),
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    clearCaptureEvidence(sessionId) {
      if (evidenceSessionId !== sessionId) return;
      evidenceSessionId = undefined;
      const next = { ...snapshot };
      delete next.voiceState;
      update(next);
    },
    applyFeatureStatuses(statuses) {
      const relevant = statuses.filter(status => status.feature === "voice_mode" || status.feature === "wake_word");
      const known = relevant.filter(status => typeof status.supported === "boolean");
      // Aggregate availability of the voice/wake surface; states remain separately evidenced.
      const supported = known.some(status => status.supported) ? true
        : relevant.length > 0 && known.length === relevant.length ? false : undefined;
      const wake = relevant.find(status => status.feature === "wake_word");
      const voice = relevant.find(status => status.feature === "voice_mode");
      const next = { ...snapshot, source: "hermes" as const };
      if (supported === undefined) delete next.supported;
      else next.supported = supported;
      delete next.wakeState;
      if (wake?.supported === true && typeof wake.running === "boolean" && next.gatewayConnected === true) {
        next.wakeState = wake.running ? "listening" : "stopped";
      }
      if (voice?.supported === false || supported !== true) delete next.voiceState;
      update(next);
    },
    applyGatewayEvent(event, activeCaptureSessionId) {
      if (event.type === "gateway.connected") {
        update({ ...snapshot, source: "hermes", gatewayConnected: true });
        return;
      }
      if (event.type === "gateway.disconnected") {
        evidenceSessionId = undefined;
        const next = { ...snapshot, source: "hermes" as const, gatewayConnected: false };
        delete next.voiceState;
        delete next.wakeState;
        update(next);
        return;
      }
      if (event.type !== "voice.status" && event.type !== "voice.transcript") return;
      if (!activeCaptureSessionId || event.sessionId !== activeCaptureSessionId || snapshot.gatewayConnected !== true) return;
      evidenceSessionId = activeCaptureSessionId;
      const next = { ...snapshot, source: "hermes" as const };
      if (event.type === "voice.transcript") next.voiceState = "idle";
      else {
        const state = event.payload?.state;
        const normalized: VoiceActivityState | undefined = state === "transcribing" ? "processing"
          : state === "idle" || state === "listening" || state === "recording" || state === "processing" || state === "error" ? state : undefined;
        if (normalized) next.voiceState = normalized;
        else delete next.voiceState;
      }
      update(next);
    },
  };
}
