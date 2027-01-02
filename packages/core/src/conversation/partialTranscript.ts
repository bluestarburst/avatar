/** Live speech text split into words that have agreed across readings and a tentative tail. */
export interface PartialTranscript {
  text: string;
  stable: string;
  tentative: string;
}

/**
 * LocalAgreement-2: words shared by the previous and current partial are stable;
 * anything new or revised stays tentative until the next reading or the final transcript.
 */
export function agreePartial(previous: string | undefined, current: string): PartialTranscript {
  const text = current.trim();
  if (!text) return { text: "", stable: "", tentative: "" };
  if (!previous?.trim()) return { text, stable: "", tentative: text };
  const before = previous.trim().split(/\s+/u);
  const words = text.split(/\s+/u);
  let agreed = 0;
  while (agreed < before.length && agreed < words.length && before[agreed] === words[agreed]) agreed += 1;
  return {
    text,
    stable: words.slice(0, agreed).join(" "),
    tentative: words.slice(agreed).join(" "),
  };
}
