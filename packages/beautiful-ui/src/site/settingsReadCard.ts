import type { ConversationToolPart } from "@assistant/ui";
import { parseSettingsForm, type SettingsFormData } from "./parseSettingsForm.js";

/** Avatar's read-only settings tool: its result carries the card the app shows. */
export const SETTINGS_READ_TOOL = "avatar_settings_read";

const CARD = /```assistant-settings-form\n([\s\S]*?)\n```\s*$/;

/**
 * The inspect card a finished settings read returned, or nothing. Hermes passes a plain
 * text result through unchanged (it flattens JSON), so the tool ends its text with the
 * fenced card. The card goes through the same bounded parser as one written in a reply,
 * so a malformed result stays an ordinary tool call.
 */
export function settingsCardFromTool(part: Pick<ConversationToolPart, "resultText" | "toolStatus">): SettingsFormData | undefined {
  if (part.toolStatus !== "succeeded" || !part.resultText) return undefined;
  const data = parseSettingsForm(CARD.exec(part.resultText)?.[1] ?? "");
  return data?.mode === "inspect" ? data : undefined;
}
