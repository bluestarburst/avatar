import type { CanonicalConversationMessage, ConversationRunSummary } from "./workspaceProtocol.js";

/** Keep failed attempts durable while presenting the newest response for each prompt. */
export function visibleConversationMessages(
  messages: readonly CanonicalConversationMessage[],
  runs: readonly ConversationRunSummary[],
): CanonicalConversationMessage[] {
  const promptByAssistant = new Map(runs.map((run) => [run.assistantMessageId, run.userMessageId]));
  const latestAssistantByPrompt = new Map<string, string>();
  const supersededPrompts = new Set<string>();
  let previousUser: CanonicalConversationMessage | undefined;
  let previousAssistant: CanonicalConversationMessage | undefined;
  for (const message of messages) {
    if (message.role === "user") {
      // Older clients resent the text as a new user turn on retry. Collapse
      // that immediately repeated, failed turn in the view without deleting
      // any canonical history or guessing across successful responses.
      if (previousUser?.text === message.text
        && previousAssistant?.status === "error"
        && promptByAssistant.get(previousAssistant.messageId) === previousUser.messageId) {
        supersededPrompts.add(previousUser.messageId);
      }
      previousUser = message;
    } else if (message.role === "assistant") {
      previousAssistant = message;
      const promptId = promptByAssistant.get(message.messageId);
      if (promptId) latestAssistantByPrompt.set(promptId, message.messageId);
    }
  }
  return messages.filter((message) => {
    if (message.role === "user") return !supersededPrompts.has(message.messageId);
    if (message.role !== "assistant") return true;
    const promptId = promptByAssistant.get(message.messageId);
    return !promptId || (!supersededPrompts.has(promptId)
      && latestAssistantByPrompt.get(promptId) === message.messageId);
  });
}
