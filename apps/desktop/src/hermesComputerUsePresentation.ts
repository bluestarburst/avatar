/** Hermes 0.21.5 approval summaries differ from its model-facing action names. */
export function computerApprovalAction(command: string | undefined, description: string | undefined): string | undefined {
  const described = description?.match(/^Allow computer_use to perform `([a-z_]+)`\?$/)?.[1];
  if (described) return described;
  const summarized = command?.match(/^computer_use:\s*([a-z_]+)\b/i)?.[1]?.toLowerCase();
  return summarized === "focus" ? "focus_app" : summarized;
}

/** The pinned Hermes capture API returns this sentinel without an error field. */
export function unavailableComputerCapture(text: string | null): boolean {
  return Boolean(text && /capture mode=(?:som|vision|ax)\s+0x0\s+window=\\?["']<no on-screen window matched app=/i.test(text));
}

export const UNAVAILABLE_COMPUTER_CAPTURE =
  "No on-screen window is available for this app. Open its window on the current desktop, then request a fresh capture. No input action was verified.";
