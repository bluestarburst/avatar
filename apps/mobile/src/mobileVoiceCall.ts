import type { VoiceCallRequest, VoiceCallState } from "@assistant/core/conversation";
import type { CallAudioSource } from "./callAudio.js";

// Matches the 16,000-byte (500 ms @ 16 kHz PCM16) / 22,000-char base64 host cap.
const MAX_AUDIO_PCM_BYTES = 16_000;
// Preserve the six-second microphone backlog limit even when a client sends
// different frame sizes. Also bound the number of tiny or malformed frames.
const MAX_PENDING_AUDIO_BYTES = 6 * 16_000 * 2;
const MAX_PENDING_AUDIO_FRAMES = 60;

function pcmBytes(frame: string): number {
  return frame.length / 4 * 3 - (frame.endsWith("==") ? 2 : frame.endsWith("=") ? 1 : 0);
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x2000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x2000));
  }
  return btoa(binary);
}

function takeNextAudioChunk(pending: string[]): string {
  const first = pending.shift()!;
  if (pending.length === 0) return first;
  const chunks = [decodeBase64(first)];
  let total = chunks[0].byteLength;
  while (pending.length > 0) {
    const next = decodeBase64(pending[0]);
    if (total + next.byteLength > MAX_AUDIO_PCM_BYTES) break;
    pending.shift();
    chunks.push(next);
    total += next.byteLength;
  }
  if (chunks.length === 1) return first;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
  return encodeBase64(merged);
}

/** One client microphone lease. Hermes on the host owns the actual voice loop. */
export function createMobileVoiceCall(options: {
  control(request: VoiceCallRequest): Promise<VoiceCallState>;
  createAudio(): CallAudioSource;
  stopSpeech(): void;
}) {
  let state: VoiceCallState & { error?: string; audioEnabled?: boolean } = { active: false, pending: false, status: "Call ended" };
  type Call = { callId: string; conversationId: string; audio: CallAudioSource; sequence: number; ended: boolean; pending: string[]; draining?: Promise<void>; playback?: Promise<void>; work?: Promise<void> };
  let call: Call | undefined;
  const listeners = new Set<() => void>();
  const update = (value: typeof state) => { state = value; listeners.forEach(listener => listener()); };
  async function stop(error?: string) {
    const current = call;
    if (!current) { if (state.error) update({ active: false, pending: false, status: "Call ended" }); return; }
    if (current.ended) return;
    current.ended = true;
    current.pending.length = 0;
    options.stopSpeech();
    update({ ...state, pending: true, status: "Ending call…", error });
    await current.audio.stop().catch(() => undefined); // Always release local capture first.
    await current.work;
    await current.draining;
    try { await options.control({ action: "stop", callId: current.callId, conversationId: current.conversationId }); }
    catch { error ??= "Your microphone is off. The host could not confirm hang-up; its microphone lease expires after 15 seconds without audio."; }
    if (call === current) { call = undefined; update({ active: false, pending: false, status: "Call ended", error }); }
  }
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    stop,
    async start(conversationId: string, model: "pocket" | "omnivoice") {
      if (call) return;
      const current: Call = { callId: crypto.randomUUID(), conversationId, audio: options.createAudio(), sequence: 0, ended: false, pending: [] };
      call = current;
      options.stopSpeech();
      update({ active: true, pending: true, status: "Preparing voice on your host…", muted: false, speaker: true, audioEnabled: true });
      current.work = (async () => {
        try {
          const result = await options.control({ action: "start", callId: current.callId, conversationId, model });
          if (current.ended) return;
          if (!result.active) throw new Error("Hermes could not start the call.");
          await current.audio.start(current.callId, pcm => {
            if (current.ended) return;
            // Bounded input, no replay. Backpressure ends the call rather than
            // submitting stale speech seconds or minutes after it was said.
            if (current.pending.length >= MAX_PENDING_AUDIO_FRAMES ||
                current.pending.reduce((bytes, frame) => bytes + pcmBytes(frame), pcmBytes(pcm)) > MAX_PENDING_AUDIO_BYTES) {
              void stop("The connection could not keep up with call audio.");
              return;
            }
            current.pending.push(pcm);
            if (!current.draining) {
              current.draining = (async () => {
                try {
                  while (!current.ended && current.pending.length > 0) {
                    const chunk = takeNextAudioChunk(current.pending);
                    const sequence = current.sequence++;
                    const next = await options.control({ action: "audio", callId: current.callId, conversationId, sequence, pcm: chunk });
                    if (current.ended) return;
                    if (!next.active) { void stop(); return; }
                    if (call === current) {
                      // A host may mute the caller, but a delayed host observation
                      // must never turn the caller's microphone back on.
                      const muteChanged = next.muted === true && !state.muted;
                      if (state.audioEnabled !== false && next.speaker === false) options.stopSpeech();
                      update({ ...state, status: next.speaker === false ? "Audio is off on your host" : next.status,
                        muted: Boolean(state.muted || next.muted), audioEnabled: next.speaker !== false });
                      if (muteChanged) await current.audio.mute(true);
                    }
                  }
                } catch (error) {
                  void stop(error instanceof Error ? error.message : "Call audio failed.");
                } finally {
                  current.draining = undefined;
                }
              })();
            }
          }, value => {
            if (current.ended) return;
            if (!value.active) { void stop(value.error || undefined); return; }
            const changed = state.muted !== value.muted;
            update({ ...state, muted: value.muted, speaker: value.speaker });
            if (changed) void options.control({ action: "mute", callId: current.callId, conversationId, enabled: value.muted }).catch(() => { void stop("Mute could not be confirmed."); });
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
      try { await current.audio.speaker(enabled); if (call === current) update({ ...state, speaker: enabled }); }
      catch (error) { update({ ...state, error: error instanceof Error ? error.message : "Could not change the audio route." }); }
    },
    async setPlaying(enabled: boolean) {
      const current = call;
      if (!current || current.ended) return;
      // A short clip may end before its start acknowledgement. Never let a
      // late start leave the host suppressing the next microphone turn.
      const send = async () => {
        if (call !== current || current.ended) return;
        try { await options.control({ action: "playback", callId: current.callId, conversationId: current.conversationId, enabled }); }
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
