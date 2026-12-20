// @vitest-environment happy-dom

import { act, cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationPanel } from "../src/components/ConversationPanel.js";
import { mockTranscriptViewport, renderTranscript as render } from "./transcriptViewport.js";

beforeEach(mockTranscriptViewport);
afterEach(() => {
  window.getSelection()?.removeAllRanges();
  cleanup();
  vi.restoreAllMocks();
});

function selectText(element: Element) {
  const range = document.createRange();
  range.selectNodeContents(element);
  range.getBoundingClientRect = () => ({ top: 100, bottom: 120, left: 20, right: 180, width: 160, height: 20, x: 20, y: 100, toJSON: () => ({}) });
  const native = window.getSelection();
  native?.removeAllRanges();
  native?.addRange(range);
  act(() => { document.dispatchEvent(new Event("selectionchange")); });
}

describe("live selection actions", () => {
  it("adds an instruction about selected assistant text to the draft without sending it", async () => {
    const user = userEvent.setup();
    const onDraft = vi.fn();
    render(<ConversationPanel
      messages={[{ id: "assistant", role: "assistant", status: "final", text: "A concise answer." }]}
      streaming={false}
      onSpeak={() => {}}
      onStopSpeaking={() => {}}
      onRecommendationDraft={onDraft}
    />);
    selectText(await screen.findByText("A concise answer."));
    expect(screen.getByRole("toolbar", { name: "Selection actions" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Explain" }));
    expect(onDraft).toHaveBeenCalledExactlyOnceWith("Explain this selected passage in plain language.\n\nSelected passage:\n> A concise answer.");
    expect(screen.queryByRole("toolbar", { name: "Selection actions" })).toBeNull();
  });

  it("does not offer actions for text selected from a user message", async () => {
    render(<ConversationPanel
      messages={[{ id: "user", role: "user", text: "Private user text" }]}
      streaming={false}
      onSpeak={() => {}}
      onStopSpeaking={() => {}}
      onRecommendationDraft={vi.fn()}
    />);
    selectText(await screen.findByText("Private user text"));
    expect(screen.queryByRole("toolbar", { name: "Selection actions" })).toBeNull();
  });

  it("keeps a custom instruction open after native selection collapses", async () => {
    const user = userEvent.setup();
    const onDraft = vi.fn();
    render(<ConversationPanel
      messages={[{ id: "assistant", role: "assistant", status: "final", text: "Explain this detail." }]}
      streaming={false}
      onSpeak={() => {}}
      onStopSpeaking={() => {}}
      onRecommendationDraft={onDraft}
    />);
    selectText(await screen.findByText("Explain this detail."));
    await user.click(screen.getByRole("button", { name: "More" }));
    const input = screen.getByRole("textbox", { name: "Ask about selection" });
    await user.click(input);
    expect(document.activeElement).toBe(input);
    act(() => {
      window.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(screen.getByRole("toolbar", { name: "Selection actions" })).toBeTruthy();
    await user.type(input, "Give an example");
    await user.click(screen.getByRole("button", { name: "Add selection instruction to draft" }));
    expect(onDraft).toHaveBeenCalledExactlyOnceWith("Give an example\n\nSelected passage:\n> Explain this detail.");
  });
});
