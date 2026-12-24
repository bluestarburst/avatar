/** Keystrokes within this time share one read of the setting. */
const CHECK_MS = 2_000;

/**
 * Prepares the next turn while the person types, only when "Keep the model
 * ready" is on: preparing can load a model for a message that is never sent.
 */
export function createTypedTurnPreparation(options: {
  keepModelReady(): Promise<boolean | undefined>;
  prepareTurn(conversationId: string): void;
}) {
  let checkedAtMs = Number.NEGATIVE_INFINITY;
  return (conversationId: string, draft: string): void => {
    if (!draft.trim() || Date.now() - checkedAtMs < CHECK_MS) return;
    checkedAtMs = Date.now();
    void options.keepModelReady().then(on => { if (on === true) options.prepareTurn(conversationId); }).catch(() => undefined);
  };
}
