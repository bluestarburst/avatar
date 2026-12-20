// @vitest-environment happy-dom

import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationPanel } from "../src/components/ConversationPanel.js";
import { mockTranscriptViewport, renderTranscript as render } from "./transcriptViewport.js";

beforeEach(mockTranscriptViewport);
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

async function latestSpeechAction(text: string) {
  return waitFor(() => {
    const message = screen.getAllByRole("article", { name: "assistant message" })
      .find((article) => within(article).queryByText(text));
    expect(message).toBeTruthy();
    return within(message!).getByRole("button", { name: "Read message aloud" });
  });
}

describe("desktop shipping transcript performance", () => {
  it("keeps a 10,000-message history inside the desktop render and interaction budgets", async () => {
    const messages = Array.from({ length: 10_000 }, (_, index) => ({
      id: `message-${index}`,
      role: index % 2 === 0 ? "user" as const : "assistant" as const,
      text: `Message ${index}: a representative assistant conversation line for transcript profiling.`,
    }));
    const onSpeak = vi.fn();
    const startedAt = performance.now();
    const view = render(
      <ConversationPanel
        messages={messages}
        streaming={false}
        onSpeak={onSpeak}
        onStopSpeaking={() => {}}
      />,
    );
    await latestSpeechAction(messages.at(-1)!.text);
    const renderMs = performance.now() - startedAt;
    const nodeCount = view.container.querySelectorAll("*").length;
    const rowCount = view.container.querySelectorAll("article").length;
    const streamStartedAt = performance.now();
    view.rerender(
      <ConversationPanel
        messages={[
          ...messages.slice(0, -1),
          { ...messages.at(-1)!, text: `${messages.at(-1)!.text} streaming delta` },
        ]}
        streaming
        onSpeak={onSpeak}
        onStopSpeaking={() => {}}
      />,
    );
    const speechButton = await latestSpeechAction(`${messages.at(-1)!.text} streaming delta`);
    const streamingUpdateMs = performance.now() - streamStartedAt;
    const interactionStartedAt = performance.now();
    fireEvent.click(speechButton);
    const interactionMs = performance.now() - interactionStartedAt;

    const prependStartedAt = performance.now();
    view.rerender(
      <ConversationPanel
        messages={[
          ...Array.from({ length: 50 }, (_, index) => ({
            id: `older-${index}`,
            role: index % 2 === 0 ? "user" as const : "assistant" as const,
            text: `Older history ${index}`,
          })),
          ...messages,
        ]}
        streaming={false}
        onSpeak={onSpeak}
        onStopSpeaking={() => {}}
      />,
    );
    const prependUpdateMs = performance.now() - prependStartedAt;
    expect(view.container.querySelector("[data-transcript-total='10050']")).toBeTruthy();

    console.log(JSON.stringify({
      surface: "desktop",
      messages: 10_000,
      renderMs,
      streamingUpdateMs,
      prependUpdateMs,
      interactionMs,
      nodeCount,
    }));

    expect(view.container.querySelector("[data-transcript-mode='virtualized']")).toBeTruthy();
    // Only the rows near the viewport mount; each assistant row carries its action buttons.
    expect(rowCount).toBeLessThanOrEqual(30);
    expect(nodeCount).toBeLessThanOrEqual(350);
    expect(renderMs).toBeLessThan(500);
    expect(streamingUpdateMs).toBeLessThan(150);
    expect(prependUpdateMs).toBeLessThan(150);
    expect(interactionMs).toBeLessThan(50);
    expect(onSpeak).toHaveBeenCalledExactlyOnceWith(messages.at(-1)!.id, `${messages.at(-1)!.text} streaming delta`);
  }, 30_000);
});
