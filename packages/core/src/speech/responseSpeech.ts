import type { CanonicalConversationMessage } from "../conversation/workspaceProtocol.js";

export interface SpeechSentence extends CanonicalConversationMessage {
  /** UTF-16 range in the canonical response, including its original whitespace/markup. */
  speechRange: { start: number; end: number };
}

/** Presentation only: never reads reasoning/tool parts or drives the agent loop. */
export function spokenText(text: string): string {
  return text.replace(/```[\s\S]*?```/g, " ").replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/https?:\/\/\S+/g, " ")
    // A voice garbles paths, emoji and short amounts, so say what a person would.
    .replace(/(?:[A-Za-z]:\\|(?<![\w/])~?\/)(?:[^\s\\/`"')]+[\\/])+([^\s\\/`"')]+)/g, "$1")
    .replace(/\p{Extended_Pictographic}[\p{Emoji_Modifier}\uFE0F\u200D\p{Extended_Pictographic}]*/gu, " ")
    .replace(/(\$?)(\d+(?:\.\d+)?)([KMBT])\b/g, (_, money: string, amount: string, unit: "K" | "M" | "B" | "T") =>
      `${amount} ${{ K: "thousand", M: "million", B: "billion", T: "trillion" }[unit]}${money && " dollars"}`)
    .replace(/[`*_#]/g, "").replace(/\s+/g, " ").trim();
}

/** Keeps a partial sentence, decimal, abbreviation or unfinished code block buffered. */
export function nextSpeechSentence(text: string, start: number, final: boolean): number | undefined {
  let fence: string | undefined;
  // Only shorten the initial wait. Later chunks retain sentence prosody.
  // Leave structured text to the normal scanner and never split a token.
  const early = !final && start === 0 && !/[\x60~\[\]<>*_#/@\\]/.test(text);
  for (let i = start; i < text.length; i++) {
    const marker = text.slice(i, i + 3);
    if (marker === "```" || marker === "~~~") {
      if (!fence) fence = marker; else if (fence === marker) fence = undefined;
      i += 2; continue;
    }
    if (early && i >= 22 && /\s/.test(text[i]!) && /\p{L}/u.test(text[i + 1] ?? "")) {
      const prefix = text.slice(0, i);
      if (/[\p{L}][,;:]$/u.test(prefix) || (i >= 72 && /\p{L}$/u.test(prefix))) return i;
    }
    if (fence || !/[.!?。！？]/.test(text[i]!)) continue;
    if (text[i] === ".") {
      if (/\d/.test(text[i - 1] ?? "") && /\d/.test(text[i + 1] ?? "")) continue;
      const word = text.slice(start, i).match(/([\p{L}.]+)$/u)?.[1] ?? "";
      if (/^(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|[A-Z])$/i.test(word)) continue;
    }
    let end = i + 1;
    while (end < text.length && /[.!?。！？”’"')\]*_`]/.test(text[end]!)) end++;
    if (end === text.length && !final && text[i] === ".") continue;
    if (end < text.length && !/[。！？]/.test(text[i]!) && !/\s/.test(text[end]!)) continue;
    return end;
  }
  if (final && !fence && start < text.length) return text.length;
  return undefined;
}

type Turn = { text: string; consumed: number; ignored: boolean; warm?: Promise<void> };
/** `lead` and `clause` are canonical text: what came before this clause, and the clause itself. */
type Clause = { message: SpeechSentence; turn: Turn; lead: string; clause: string };

/** One playback queue for chat/avatar. Streaming sentences and the final tail are spoken exactly once. */
export class ResponseSpeech {
  private readonly turns = new Map<string, Turn>();
  private readonly retired = new Set<string>();
  private readonly startedAt = Date.now();
  private queue: Clause[] = [];
  private current?: Clause;
  private draining = false;
  private generation = 0;
  private playback = new AbortController();
  private playing?: Turn;
  private prefetched?: SpeechSentence;

  constructor(private readonly speak: (message: SpeechSentence) => void | Promise<void>,
    private readonly prepare?: (message: CanonicalConversationMessage) => Promise<void>,
    private readonly preload?: (message: SpeechSentence, signal: AbortSignal) => void) {}

  /** Playback has started, so the host can render one more clause of this reply. */
  playbackStarted(message: SpeechSentence): void {
    const turn = this.turns.get(message.messageId);
    if (!turn || turn.ignored || !this.preload) return;
    this.playing = turn;
    this.preloadNext();
  }

  private preloadNext(): void {
    const next = this.queue[0];
    if (!next || next.turn !== this.playing || next.turn.ignored || next.message === this.prefetched) return;
    this.prefetched = next.message;
    this.preload?.(next.message, this.playback.signal);
  }

  /** The canonical text of the reply up to `fraction` of the clause now playing, in whole words. */
  heard(fraction: number): string | undefined {
    if (!this.current) return undefined;
    const { lead, clause } = this.current;
    let end = Math.round(clause.length * Math.min(1, Math.max(0, fraction)));
    while (end > 0 && end < clause.length && !/\s/u.test(clause[end]!)) end--;
    const heard = (lead + clause.slice(0, end)).trim();
    // An interruption on the very first word still leaves a reply that was cut short.
    return heard || clause.trim().split(/\s+/u, 1)[0];
  }

  stop(): void {
    this.current = undefined;
    this.generation++;
    this.playback.abort();
    this.playback = new AbortController();
    this.playing = this.prefetched = undefined;
    this.queue = [];
    for (const [id, turn] of this.turns) { turn.ignored = true; this.retired.add(id); }
  }

  observe(messages: readonly CanonicalConversationMessage[], enabled: boolean,
    streaming: readonly { messageId: string; text: string }[] = []): void {
    if (!enabled) this.stop();
    const live = new Map(streaming.map(stream => [stream.messageId, stream.text]));
    for (const original of messages) {
      if (original.role !== "assistant" || this.retired.has(original.messageId)) continue;
      const final = original.status === "final";
      const message = final ? original : { ...original, text: live.get(original.messageId) ?? original.text };
      let turn = this.turns.get(message.messageId);
      if (!turn) {
        const timestamp = final ? message.finalizedAt : message.createdAt;
        turn = { text: "", consumed: 0, ignored: !enabled || !timestamp || Date.parse(timestamp) < this.startedAt };
        this.turns.set(message.messageId, turn);
      }
      if (turn.ignored) { this.retired.add(message.messageId); continue; }
      if (message.status === "error" || message.status === "cancelled" || message.finishReason === "tool") {
        turn.ignored = true; this.retired.add(message.messageId); continue;
      }
      if (!message.text.startsWith(turn.text.slice(0, turn.consumed))) { turn.ignored = true; continue; }
      turn.text = message.text;
      if (!turn.warm) {
        turn.warm = (this.prepare?.(message) ?? Promise.resolve()).catch(error => { turn!.ignored = true; throw error; });
        void turn.warm.catch(() => undefined);
      }
      for (let end = nextSpeechSentence(message.text, turn.consumed, final); end !== undefined;
        end = nextSpeechSentence(message.text, turn.consumed, final)) {
        const start = turn.consumed;
        turn.consumed = end;
        const text = spokenText(message.text.slice(start, end));
        if (text) this.queue.push({ turn, lead: message.text.slice(0, start), clause: message.text.slice(start, end), message: { ...message, text, parts: [], speechRange: { start, end } } });
      }
      if (final) { this.retired.add(message.messageId); turn.text = ""; }
    }
    while (this.turns.size > 256) {
      const oldest = this.turns.keys().next().value!;
      if (this.queue.some(entry => entry.turn === this.turns.get(oldest))) break;
      this.turns.delete(oldest);
    }
    this.preloadNext();
    void this.drain();
  }

  private async untilStopped(work: Promise<void>, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new DOMException("Speech stopped.", "AbortError");
    let abort!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      abort = () => reject(new DOMException("Speech stopped.", "AbortError"));
      signal.addEventListener("abort", abort, { once: true });
    });
    try { await Promise.race([work, stopped]); }
    finally { signal.removeEventListener("abort", abort); }
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length) {
        const entry = this.queue.shift()!, generation = this.generation, signal = this.playback.signal;
        if (entry.turn.ignored) continue;
        try {
          await this.untilStopped(entry.turn.warm ?? Promise.resolve(), signal);
          if (entry.turn.ignored || generation !== this.generation) continue;
          this.current = entry;
          await this.untilStopped(Promise.resolve(this.speak(entry.message)), signal);
        } catch {
          // Skip only this clause. A failed host clip must not silence the
          // reply's remaining clauses, and a stop already cleared the queue.
        }
        finally {
          this.playing = this.prefetched = undefined;
          if (this.current === entry) this.current = undefined;
        }
      }
    } finally { this.draining = false; }
  }
}
