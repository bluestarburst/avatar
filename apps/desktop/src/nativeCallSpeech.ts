import { nextSpeechSentence, spokenText } from "@assistant/core/browser";

/** `lead` is the reply before this phrase, so an interruption can say how much was heard. */
export type CallPhrase = { text: string; lead: string };

/** One assistant response. Only append-only text is safe to speak before settlement. */
export class NativeCallSpeech {
  private messageId?: string;
  private text = "";
  private consumed = 0;

  push(messageId: string, value: string, final: boolean): CallPhrase[] {
    this.messageId ??= messageId;
    if (messageId !== this.messageId) return [];
    if (final) this.settle(value);
    else this.text += value;
    const phrases: CallPhrase[] = [];
    for (;;) {
      const end = nextSpeechSentence(this.text, this.consumed, final);
      if (end === undefined) break;
      let lead = this.text.slice(0, this.consumed);
      let remaining = spokenText(this.text.slice(this.consumed, end));
      this.consumed = end;
      while (remaining) {
        const split = remaining.length <= 360 ? remaining.length : remaining.lastIndexOf(" ", 360);
        const length = split > 0 ? split : 360;
        const text = remaining.slice(0, length);
        phrases.push({ text, lead });
        lead += `${text} `;
        remaining = remaining.slice(length).trimStart();
      }
    }
    return phrases;
  }

  /** The saved reply can differ from its live pieces. Go on after the last words already queued. */
  private settle(value: string) {
    const queued = this.text.slice(0, this.consumed);
    if (!value.startsWith(queued)) {
      const last = queued.trimEnd().slice(-24);
      const at = last ? value.lastIndexOf(last) : 0;
      console.warn("[Assistant][voice-call]", "saved reply differs from its live text", { queued: queued.length, resumed: at >= 0 });
      this.consumed = at < 0 ? value.length : at + last.length;
    }
    this.text = value;
  }
}
