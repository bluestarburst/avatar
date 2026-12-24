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

/** Sends one call's microphone frames in order, merging those that waited. */
export function createCallMicrophone(options: {
  /** Resolves false when the call is over. */
  send(sequence: number, pcm: string): Promise<boolean>;
  fail(message?: string): void;
}) {
  const pending: string[] = [];
  let sequence = 0, ended = false, draining: Promise<void> | undefined;
  const fail = (message?: string) => { if (!ended) { ended = true; options.fail(message); } };
  async function drain() {
    try {
      while (!ended && pending.length > 0) {
        if (!await options.send(sequence++, takeNextAudioChunk(pending))) { fail(); return; }
      }
    } catch (error) {
      fail(error instanceof Error ? error.message : typeof error === "string" ? error : "Call audio failed.");
    } finally { draining = undefined; }
  }
  return {
    push(pcm: string) {
      if (ended) return;
      // Bounded input, no replay. Backpressure ends the call rather than
      // submitting stale speech seconds or minutes after it was said.
      if (pending.length >= MAX_PENDING_AUDIO_FRAMES
        || pending.reduce((bytes, frame) => bytes + pcmBytes(frame), pcmBytes(pcm)) > MAX_PENDING_AUDIO_BYTES) {
        fail("The connection could not keep up with call audio.");
        return;
      }
      pending.push(pcm);
      draining ??= drain();
    },
    /** Drops what was not sent and settles once the last request has. */
    async stop() { ended = true; pending.length = 0; await draining; },
  };
}
