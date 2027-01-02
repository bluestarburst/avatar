import type { CallAudioSource } from "@assistant/core/browser";
import { agreePartial, createCallMicrophone, type CallFloor, type PartialTranscript, type VoiceCallRequest, type VoiceCallState } from "@assistant/core/conversation";

/** One client microphone lease. Hermes on the host owns the actual voice loop. */
export function createMobileVoiceCall(options: {
  control(request: VoiceCallRequest): Promise<VoiceCallState>;
  createAudio(): CallAudioSource;
  stopSpeech(): void;
  /** Quiet, hold, resume or stop the reply being played: the caller may be talking over it. */
  onFloor?(floor: CallFloor): void;
}) {
  let state: VoiceCallState & { error?: string; audioEnabled?: boolean; partial?: PartialTranscript } = { active: false, pending: false, status: "Call ended" };
  type Call = { callId: string; conversationId: string; audio: CallAudioSource; microphone: ReturnType<typeof createCallMicrophone>; floor: CallFloor; ended: boolean; playback?: Promise<void>; work?: Promise<void> };
  let call: Call | undefined;
  const listeners = new Set<() => void>();
  const meters = new Set<NonNullable<CallAudioSource["onLevel"]>>();
  const reportLevel: NonNullable<CallAudioSource["onLevel"]> = (level, side) => { meters.forEach(meter => meter(level, side)); };
  const update = (value: typeof state) => { state = value; listeners.forEach(listener => listener()); };
  function follow(current: Call, floor: CallFloor = "play") {
    if (call !== current || current.ended || current.floor === floor) return;
    current.floor = floor;
    options.onFloor?.(floor);
  }
  /** `over`: the phone's own call already ended, so it is shown as ended without waiting for a host that may be gone. */
  async function stop(error?: string, over = false) {
    const current = call;
    if (!current) { if (state.error) update({ active: false, pending: false, status: "Call ended" }); return; }
    if (current.ended) return;
    current.ended = true;
    const sent = current.microphone.stop();
    options.stopSpeech();
    update({ ...state, pending: true, status: "Ending call…", error, partial: undefined });
    await current.audio.stop().catch(() => undefined); // Always release local capture first.
    await current.work;
    if (over) { call = undefined; update({ active: false, pending: false, status: "Call ended", error }); }
    await sent;
    try { await options.control({ action: "stop", callId: current.callId, conversationId: current.conversationId }); }
    catch { error ??= "Your microphone is off. The host could not confirm hang-up; its microphone lease expires after 15 seconds without audio."; }
    if (call === current || !call) { call = undefined; update({ active: false, pending: false, status: "Call ended", error }); }
  }
  return {
    getSnapshot: () => state,
    nativeAudio: () => Boolean(call?.audio.nativeAudio && !call.ended),
    refresh: () => call?.audio.refresh?.().catch(() => stop("Could not confirm call state.")),
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    /** How loud each side of the call is. The page reports its own playback; an iPhone call reports both. */
    subscribeLevel(meter: NonNullable<CallAudioSource["onLevel"]>) { meters.add(meter); return () => { meters.delete(meter); }; },
    reportLevel,
    stop,
    async start(conversationId: string, model: "pocket" | "omnivoice") {
      if (call) return;
      const current: Call = { callId: crypto.randomUUID(), conversationId, audio: options.createAudio(), floor: "play", ended: false,
        microphone: createCallMicrophone({
          async send(sequence, pcm) {
            const next = await options.control({ action: "audio", callId: current.callId, conversationId, sequence, pcm });
            if (current.ended || !next.active) return next.active;
            // A host may mute the caller, but a delayed host observation
            // must never turn the caller's microphone back on.
            const muteChanged = next.muted === true && !state.muted;
            if (state.audioEnabled !== false && next.speaker === false) options.stopSpeech();
            update({ ...state, status: next.speaker === false ? "Audio is off on your host" : next.status,
              muted: Boolean(state.muted || next.muted), audioEnabled: next.speaker !== false });
            follow(current, next.floor);
            if (muteChanged) await current.audio.mute(true);
            return true;
          },
          fail: message => { void stop(message); },
        }) };
      call = current;
      current.audio.onLevel = reportLevel;
      options.stopSpeech();
      update({ active: true, pending: true, status: "Preparing voice on your computer…", muted: false, speaker: true, audioEnabled: true, partial: undefined });
      current.work = (async () => {
        try {
          const result = await options.control({ action: "start", callId: current.callId, conversationId, model, ...(current.audio.nativeAudio ? { nativeAudio: true as const } : {}) });
          if (current.ended) return;
          if (!result.active) throw new Error("Hermes could not start the call.");
          await current.audio.start(current.callId, current.microphone.push, value => {
            if (current.ended) return;
            if (!value.active) { void stop(value.error || undefined, true); return; }
            const changed = state.muted !== value.muted;
            update({ ...state, muted: value.muted, speaker: value.speaker });
            if (changed && !current.audio.nativeAudio) void options.control({ action: "mute", callId: current.callId, conversationId, enabled: value.muted }).catch(() => { void stop("Mute could not be confirmed."); });
          });
          if (current.ended) { await current.audio.stop(); return; }
          update({ ...state, ...result, speaker: state.speaker, muted: state.muted, pending: false, startedAt: Date.now() });
        } catch (error) {
          // Stop after the start operation settles, avoiding a self-await.
          queueMicrotask(() => { void stop(error instanceof Error ? error.message : "Call could not start."); });
        }
      })();
      await current.work;
    },
    /** Live caller speech for the active call; an empty string clears it at the final transcript. */
    applyPartial(callId: string, text: string) {
      const current = call;
      if (!current || current.ended || current.callId !== callId) return;
      const partial = text.trim() ? agreePartial(state.partial?.text, text) : undefined;
      update({ ...state, partial });
    },
    async setMuted(enabled: boolean) {
      const current = call;
      if (!current || current.ended || state.pending) return;
      try {
        await current.audio.mute(enabled);
      } catch { await stop("Microphone mute could not be confirmed."); }
    },
    async setSpeaker(enabled: boolean) {
      const current = call;
      if (!current || current.ended || state.pending) return;
      try { await current.audio.speaker(enabled); if (call === current && !current.audio.nativeAudio) update({ ...state, speaker: enabled }); }
      catch (error) { update({ ...state, error: error instanceof Error ? error.message : "Could not change the audio route." }); }
    },
    /** `text` is the clause that starts; `heard` is how much of an interrupted reply was played. */
    async setPlaying(enabled: boolean, detail: { text?: string; heard?: string } = {}) {
      const current = call;
      if (!current || current.ended) return;
      if (current.audio.nativeAudio) return;
      // A short clip may end before its start acknowledgement. Never let a
      // late start leave the host suppressing the next microphone turn.
      const send = async () => {
        if (call !== current || current.ended) return;
        try {
          const next = await options.control({ action: "playback", callId: current.callId, conversationId: current.conversationId, enabled,
            ...(detail.text ? { text: detail.text.slice(0, 8000) } : {}), ...(detail.heard ? { heard: detail.heard.slice(0, 8000) } : {}) });
          follow(current, next.floor);
        }
        catch { if (call === current && !current.ended) void stop("Call playback could not be confirmed."); }
      };
      current.playback = current.playback ? current.playback.then(send) : send();
      await current.playback;
    },
  };
}

/** Calls speak with the host's voice: use Pocket TTS when the host lacks the preferred OmniVoice. */
export async function callVoiceModel(
  readHostVoice: (model: "pocket" | "omnivoice") => Promise<{ installed: boolean }>,
  preferred: "pocket" | "omnivoice",
): Promise<"pocket" | "omnivoice"> {
  if (preferred === "pocket") return preferred;
  try {
    if ((await readHostVoice("omnivoice")).installed) return "omnivoice";
    if ((await readHostVoice("pocket")).installed) return "pocket";
  } catch { /* Older hosts cannot report voice setup; their start error stays authoritative. */ }
  return preferred;
}
