/** Hermes command-provider cap and Pocket's per-chunk token budget (see pocket_tts.default_parameters). */
export const HERMES_MAX_SPEECH_CHARS = 800;
export const POCKET_MAX_TOKENS_PER_CHUNK = 50;

const TERMINAL = ".!?。！？";
const SOFT = ",;:-\u2013\u2014";

export function splitPocketSpeechText(text: string, maximum = HERMES_MAX_SPEECH_CHARS): string[] {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("Text is required for speech.");
  if ([...trimmed].length <= maximum) return [withTerminalPunctuation(trimmed)];

  const sentences = trimmed.match(/[^.!?。！？]*[.!?。！？]+|[^.!?。！？]+$/g) ?? [trimmed];
  const packed: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    const normalized = withTerminalPunctuation(sentence.trim());
    if (!normalized) continue;
    if ([...normalized].length > maximum) {
      if (current) {
        packed.push(current);
        current = "";
      }
      const softParts = splitOnSoftBoundaries(normalized, maximum);
      for (const part of softParts) packed.push(withTerminalPunctuation(part));
      continue;
    }
    const candidate = current ? `${current} ${normalized}` : normalized;
    if ([...candidate].length <= maximum) {
      current = candidate;
      continue;
    }
    if (current) packed.push(current);
    current = normalized;
  }
  if (current) packed.push(current);
  const chunks: string[] = [];
  for (const piece of packed) {
    if ([...piece].length <= maximum) chunks.push(piece);
    else pushChunk(chunks, piece, maximum);
  }
  if (chunks.length === 0) throw new Error("Text is required for speech.");
  return chunks;
}

function splitOnSoftBoundaries(text: string, maximum: number): string[] {
  const pieces: string[] = [];
  let current = "";
  for (const segment of text.split(new RegExp(`([${escapeForClass(SOFT)}])`))) {
    const piece = segment.trim();
    if (!piece) continue;
    const candidate = current ? `${current}${segment.startsWith(" ") ? "" : " "}${piece}` : piece;
    if ([...candidate].length <= maximum) {
      current = candidate;
      continue;
    }
    if (current) pieces.push(current);
    if ([...piece].length <= maximum) current = piece;
    else {
      pieces.push(...splitWords(piece, maximum));
      current = "";
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

function splitWords(text: string, maximum: number): string[] {
  const parts: string[] = [];
  let current = "";
  for (const word of text.split(/\s+/)) {
    const next = current ? `${current} ${word}` : word;
    if ([...next].length <= maximum) {
      current = next;
      continue;
    }
    if (current) parts.push(withTerminalPunctuation(current));
    current = word;
  }
  if (current) parts.push(withTerminalPunctuation(current));
  return parts;
}

function pushChunk(chunks: string[], piece: string, maximum: number): void {
  const normalized = withTerminalPunctuation(piece);
  if ([...normalized].length <= maximum) {
    chunks.push(normalized);
    return;
  }
  chunks.push(...splitWords(normalized, maximum));
}

function withTerminalPunctuation(text: string): string {
  if (!text) return "";
  const last = text.at(-1) ?? "";
  if (TERMINAL.includes(last) || SOFT.includes(last)) return text;
  return `${text}.`;
}

function escapeForClass(value: string): string {
  return value.replace(/[-\\^$*+?.()|[\]{}]/g, "\\$&");
}

/** Short linear fade at chunk boundaries (~8 ms at 24 kHz by default). */
export function fadeOutTail(samples: Float32Array, sampleRate: number, milliseconds = 8): void {
  const fadeSamples = Math.min(samples.length, Math.max(1, Math.round((sampleRate * milliseconds) / 1_000)));
  for (let index = 0; index < fadeSamples; index += 1) {
    const gain = 1 - (index + 1) / fadeSamples;
    const at = samples.length - fadeSamples + index;
    samples[at] = (samples[at] ?? 0) * gain;
  }
}