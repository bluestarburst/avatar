// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import type { ConversationToolPart } from "@assistant/ui";
import { afterEach, describe, expect, it } from "vitest";
import { BeautifulMessage } from "@assistant/beautiful-ui/site/BeautifulMessage";

afterEach(cleanup);

const CARD = {
  title: "Avatar settings", mode: "inspect",
  sections: [{ title: "Profiles", fields: [{ key: "profile.builder", label: "Builder", kind: "readonly", value: "Model config: Performance" }] }],
};

describe("Avatar settings read", () => {
  it("shows the card the tool returned instead of a tool call, in place", () => {
    renderMessage(settingsTool(withCard("Avatar runs on a 4B model.", CARD), "succeeded"));
    expect(screen.getByLabelText("Avatar settings")).toBeTruthy();
    expect(screen.getByText("Model config: Performance")).toBeTruthy();
    expect(screen.getByText("Answer.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Tool activity|tool call/i })).toBeNull();
  });

  it("keeps an unfinished, failed or malformed read as an ordinary tool call", () => {
    for (const [result, status] of [
      [withCard("Still reading.", CARD), "running"],
      [JSON.stringify({ error: "avatar is not available on this computer." }), "succeeded"],
      [withCard("Edit card.", { title: "x", mode: "form", sections: [] }), "succeeded"],
      ["Plain text, no card.", "succeeded"],
    ] as const) {
      renderMessage(settingsTool(result, status));
      expect(screen.queryByLabelText("Avatar settings")).toBeNull();
      expect(screen.getByRole("button", { name: /tool call|Tool activity/i })).toBeTruthy();
      cleanup();
    }
  });
});

function renderMessage(part: ConversationToolPart) {
  render(<BeautifulMessage conversational pending={false} speaking={false} onSpeak={() => {}} onStopSpeaking={() => {}}
    message={{ id: "reply", role: "assistant", status: "final", text: "", parts: [part,
      { partId: "answer", messageId: "reply", ordinal: 1, status: "final", kind: "text", text: "Answer." }] }} />);
}

function withCard(summary: string, card: unknown) {
  return `${summary}

The app shows the card.

\`\`\`assistant-settings-form
${JSON.stringify(card)}
\`\`\``;
}

function settingsTool(result: string, toolStatus: ConversationToolPart["toolStatus"]): ConversationToolPart {
  return { partId: "part-settings", messageId: "reply", ordinal: 0, status: "final", kind: "tool", toolCallId: "call-settings",
    toolId: "avatar_settings_read", title: "avatar_settings_read", toolStatus, summary: null,
    resultText: result, providerId: null, fabricAuditId: null };
}
