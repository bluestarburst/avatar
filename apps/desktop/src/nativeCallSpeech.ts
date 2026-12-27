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
    if (final && !value.startsWith(this.text.slice(0, this.consumed))) return [];
    this.text = final ? value : this.text + value;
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
}
