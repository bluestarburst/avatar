import type { NativeHermesGatewayEvent } from "./tauriBridge.js";
import type { CallAudioSource, NativeTtsModelId } from "@assistant/core/browser";
import { agreePartial, createCallMicrophone, type CallFloor, type PartialTranscript } from "@assistant/core/conversation";

export type NativeVoiceState = {
  active: boolean;
  pending: boolean;
  status: string;
  error?: string;
  sessionId?: string;
  startedAt?: number;
  muted?: boolean;
  speaker?: boolean;
  conversationId?: string;
  /** A paired device's call: its own microphone and speaker, this host's Hermes. */
  remote?: boolean;
  /** Live caller speech while the turn is still being spoken. */
  partial?: PartialTranscript;
};

/**
 * One call. Hermes owns turn-taking, VAD and STT. A call made here also lends
 * Hermes this page's microphone; a paired device sends its own.
 */
export function createNativeVoiceSession(options: {
  control(params: Record<string, unknown>): Promise<unknown>;
  ensureConversation(): Promise<{ conversationId: string }>;
  sendPrompt(text: string, conversationId: string, call: { callId: string; remote: boolean }): Promise<unknown>;
  /** A call in which something was said is over, however it ended. */
  onEnded?(call: { callId: string; conversationId: string; durationMs: number }): void;
  stopPresentationSpeech(): void;
  createMicrophone(): CallAudioSource;
  /** Quiet, hold, resume or stop the reply played here: the caller may be talking over it. */
  onFloor?(floor: CallFloor): void;
  /** The caller will send a message: the call has opened, or they are speaking now. */
  onSpeaking?(conversationId: string): void;
}) {
  let state: NativeVoiceState = { active: false, pending: false, status: "Voice is off" };
  type Target = { sessionId: string; conversationId?: string; remote?: boolean; ending?: boolean; starting?: boolean; submitted?: boolean; microphone?: CallAudioSource; frames?: ReturnType<typeof createCallMicrophone>; floor?: CallFloor; partial?: PartialTranscript; playback?: Promise<void>; work?: Promise<void>; stopping?: Promise<void> };
  let target: Target | undefined;
  const listeners = new Set<() => void>();
  /** Settles once everything said in this call has been handed over. */
  let said: Promise<unknown> | undefined;
  const update = (next: NativeVoiceState) => {
    const { active, sessionId, conversationId, startedAt } = state;
    state = next;
    for (const listener of listeners) listener();
    if (!active || next.active || !said) return;
    const delivered = said;
    said = undefined;
    if (!sessionId || !conversationId || !startedAt) return;
    const durationMs = Date.now() - startedAt;
    void delivered.then(() => options.onEnded?.({ callId: sessionId, conversationId, durationMs }));
  };
  async function stopCapture(sessionId: string) {
    const result = await options.control({ action: "stop", session_id: sessionId }) as { active?: boolean };
    if (result?.active !== false) throw new Error("Hermes did not confirm voice stopped.");
  }
  function follow(current: Target, floor: CallFloor = "play") {
    if (target !== current || current.ending || (current.floor ?? "play") === floor) return;
    current.floor = floor;
    options.onFloor?.(floor);
  }
  /** This page's microphone is released before anything waits on Hermes. */
  async function releaseMicrophone(current: Target) {
    const { microphone, frames } = current;
    current.microphone = current.frames = undefined;
    const sent = frames?.stop();
    await microphone?.stop().catch(() => undefined);
    await sent;
  }
  async function openMicrophone(current: Target) {
    const microphone = options.createMicrophone();
    const fail = (message?: string) => {
      if (target !== current || current.ending) return;
      void stop().then(() => { if (message && !target) update({ ...state, error: message }); });
    };
    const frames = createCallMicrophone({
      async send(sequence, pcm) {
        const result = await options.control({ action: "audio", session_id: current.sessionId, sequence, pcm }) as { active?: boolean; floor?: CallFloor; speaking?: boolean };
        follow(current, result?.floor);
        if (result?.speaking && current.conversationId) options.onSpeaking?.(current.conversationId);
        return result?.active === true;
      },
      fail,
    });
    current.microphone = microphone;
    current.frames = frames;
    await microphone.start(current.sessionId, frames.push, value => { if (!value.active) fail(value.error); });
  }
  async function stop() {
    const current = target;
    if (!current) { if (state.error) update({ active: false, pending: false, status: "Voice is off" }); return; }
    current.ending = true;
    if (current.stopping) return current.stopping;
    current.partial = undefined;
    update({ ...state, pending: true, status: "Stopping voice…", partial: undefined });
    if (!current.remote) options.onFloor?.("stop");
    current.stopping = (async () => {
      await releaseMicrophone(current);
      // Fence the native capture while its start request may still be preparing
      // models. A later start for the same ID must not acquire the microphone.
      if (current.starting && current.submitted) {
        try { await stopCapture(current.sessionId); } catch { /* Final Stop below resolves ownership. */ }
      }
      await current.work;
      await releaseMicrophone(current);
      if (target !== current) return;
      try {
        await stopCapture(current.sessionId);
        if (target === current) { target = undefined; update({ active: false, pending: false, status: "Voice is off" }); }
      } catch (error) {
        update({ ...state, pending: false, error: String(error), status: "Could not confirm voice stopped" });
      } finally { current.stopping = undefined; }
    })();
    return current.stopping;
  }
  async function setControl(action: "mute" | "speaker", enabled: boolean) {
    const current = target;
    if (!current || current.ending || state.pending) return;
    update({ ...state, pending: true });
    current.work = (async () => {
      try {
        if (action === "mute" && enabled) await current.microphone?.mute(true);
        const result = await options.control({ action, session_id: current.sessionId, enabled }) as { active?: boolean; muted?: boolean; speaker?: boolean };
        const key = action === "mute" ? "muted" : "speaker";
        if (result.active !== true || result[key] !== enabled) throw new Error("Hermes did not confirm the call control.");
        if (action === "mute" && !enabled) await current.microphone?.mute(false);
        if (target === current) update({ ...state, [key]: enabled, pending: Boolean(current.ending), error: undefined });
      } catch (error) {
        if (target === current) update({ ...state, pending: Boolean(current.ending), error: String(error) });
      }
    })();
    await current.work;
  }
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    stop,
    setMuted: (enabled: boolean) => setControl("mute", enabled),
    setSpeaker: (enabled: boolean) => setControl("speaker", enabled),
    /** What this page's speaker does now, so Hermes knows its own voice from the caller's. */
    async setPlaying(enabled: boolean, detail: { text?: string; heard?: string } = {}) {
      const current = target;
      if (!current || current.ending || current.remote) return;
      const send = async () => {
        if (target !== current || current.ending) return;
        try {
          const result = await options.control({ action: "playback", session_id: current.sessionId, enabled,
            ...(detail.text ? { text: detail.text.slice(0, 8000) } : {}), ...(detail.heard ? { heard: detail.heard.slice(0, 8000) } : {}) }) as { floor?: CallFloor };
          follow(current, result?.floor);
        } catch (error) {
          if (target !== current || current.ending) return;
          await stop();
          if (!target) update({ ...state, error: String(error) });
        }
      };
      current.playback = (current.playback ?? Promise.resolve()).then(send);
      await current.playback;
    },
    /** A reloaded page has lost its microphone, so a call Hermes still holds for it is over. */
    async refresh() {
      if (state.pending) return;
      const result = await options.control({ action: "status" }) as { active?: boolean; sessionId?: string };
      if (target || result?.active !== true || !result.sessionId) return;
      await stopCapture(result.sessionId);
    },
    async start(model: NativeTtsModelId, input?: { sessionId: string }) {
      if (target) return target.work;
      const current: Target = { sessionId: input?.sessionId ?? crypto.randomUUID(), starting: true, remote: Boolean(input) };
      target = current;
      let submitted = false;
      options.stopPresentationSpeech();
      update({ active: true, pending: true, sessionId: current.sessionId, remote: Boolean(current.remote), muted: false, speaker: true, status: "Preparing local voice…" });
      current.work = (async () => {
        try {
          current.conversationId = (await options.ensureConversation()).conversationId;
          if (target !== current) return;
          if (current.ending) { target = undefined; update({ active: false, pending: false, status: "Voice is off" }); return; }
          submitted = true;
          current.submitted = true;
          const result = await options.control({ action: "start", session_id: current.sessionId, model }) as { active?: boolean };
          if (target !== current) return;
          if (result?.active !== true) throw new Error("Hermes did not confirm voice recording.");
          if (!current.remote && !current.ending) await openMicrophone(current);
          if (target !== current) return;
          if (!current.ending) options.onSpeaking?.(current.conversationId);
          update({ ...state, active: true, conversationId: current.conversationId, startedAt: Date.now(), pending: Boolean(current.ending), status: current.ending ? "Stopping voice…" : state.status === "Preparing local voice…" ? "Listening…" : state.status });
        } catch (error) {
          await releaseMicrophone(current);
          if (target === current) {
            // A lost start response is ambiguous. Ask the same native owner to
            // stop this exact capture; never start a replacement microphone loop.
            if (submitted) {
              try { await stopCapture(current.sessionId); } catch {
                try {
                  const proof = await options.control({ action: "status" }) as { active?: boolean; sessionId?: string };
                  if (proof?.active === false) {
                    target = undefined;
                    update({ active: false, pending: false, sessionId: current.sessionId, status: "Voice could not start", error: String(error) });
                    return;
                  }
                  if (proof?.active === true && proof.sessionId) current.sessionId = proof.sessionId;
                } catch { /* Retain the unresolved capture, never start another. */ }
                update({ ...state, sessionId: current.sessionId, pending: false, status: "Voice start was not confirmed", error: String(error) });
                return; // Preserve the capture so Stop can resolve an ambiguous start.
              }
            }
            target = undefined;
            update({ active: false, pending: false, sessionId: current.sessionId, status: current.ending ? "Voice is off" : "Voice could not start", error: current.ending ? undefined : String(error) });
          }
        }
      })().finally(() => { current.starting = false; });
      await current.work;
    },
    applyEvent(event: NativeHermesGatewayEvent) {
      if (event.type === "gateway.disconnected") {
        // Disconnect is not proof the host released the microphone. Retain the
        // exact capture for an explicit Stop after reconnection.
        if (target) update({ ...state, status: "Voice connection lost", error: "Reconnect to confirm voice status or stop recording." });
        return;
      }
      const current = target;
      if (!current || event.sessionId !== current.sessionId) return;
      if (current.ending && !(event.type === "voice.status" && event.payload?.state === "idle")) return;
      if (event.type === "voice.status") {
        const value = event.payload?.state;
        if (value === "idle") {
          // Hermes gives up on a call that sends no sound, such as one whose microphone never opened.
          const silent = current.microphone && current.starting && !current.ending;
          current.partial = undefined;
          target = undefined;
          void releaseMicrophone(current);
          update({ active: false, pending: false, status: "Voice is off", ...(silent ? { error: "The microphone did not open. Check that Avatar may use it, then call again." } : {}) });
        } else {
          const status = value === "transcribing" ? "Transcribing locally…"
            : value === "listening" || value === "recording" ? "Listening…" : undefined;
          if (status) {
            current.partial = undefined;
            update({ ...state, status, partial: undefined });
          }
        }
      } else if (event.type === "voice.partial") {
        const text = typeof event.payload?.text === "string" ? event.payload.text.trim() : "";
        if (state.muted || !text) return;
        current.partial = agreePartial(current.partial?.text, text);
        update({ ...state, partial: current.partial });
      } else if (event.type === "voice.transcript") {
        current.partial = undefined;
        if (state.partial) update({ ...state, partial: undefined });
        if (event.payload?.stop_phrase === true || event.payload?.no_speech_limit === true) {
          target = undefined;
          void releaseMicrophone(current);
          update({ active: false, pending: false, status: "Voice is off" });
          return;
        }
        const text = event.payload?.text;
        if (state.muted || typeof text !== "string" || !text.trim() || !current.conversationId) return;
        update({ ...state, status: "Responding…", partial: undefined });
        let delivery: Promise<unknown>;
        try {
          delivery = options.sendPrompt(text.trim(), current.conversationId, { callId: current.sessionId, remote: Boolean(current.remote) });
        } catch (error) { delivery = Promise.reject(error); }
        said = Promise.allSettled([said, delivery]);
        void delivery.catch(async error => {
          await stop();
          update({ ...state, sessionId: current.sessionId, error: String(error) });
        });
      }
    },
  };
}
