// @vitest-environment happy-dom

import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MobileConversation, type MobileConversationMessage } from "../src/MobileApp.js";

afterEach(cleanup);

describe("mobile shipping transcript performance", () => {
  it("keeps a 10,000-message history inside the mobile render and interaction budgets", () => {
    const messages: MobileConversationMessage[] = Array.from(
      { length: 10_000 },
      (_, index) => ({
        id: `message-${index}`,
        role: index % 2 === 0 ? "user" : "assistant",
        text: `Message ${index}: a representative assistant conversation line for transcript profiling.`,
      }),
    );
    const onSpeak = vi.fn();
    const startedAt = performance.now();
    const view = render(
      <MobileConversation
        messages={messages}
        busy={false}
        workspaceEnabled
        hasActiveConversation
        historyHasMore={false}
        loadingOlderHistory={false}
        onLoadOlder={() => {}}
       
        onSpeak={onSpeak}
        onStopSpeaking={() => {}}
      />,
    );
    const renderMs = performance.now() - startedAt;
    const nodeCount = view.container.querySelectorAll("*").length;
    const streamStartedAt = performance.now();
    view.rerender(
      <MobileConversation
        messages={[
          ...messages.slice(0, -1),
          { ...messages.at(-1)!, text: `${messages.at(-1)!.text} streaming delta` },
        ]}
        busy
        workspaceEnabled
        hasActiveConversation
        historyHasMore={false}
        loadingOlderHistory={false}
        onLoadOlder={() => {}}
       
        onSpeak={onSpeak}
        onStopSpeaking={() => {}}
      />,
    );
    const streamingUpdateMs = performance.now() - streamStartedAt;
    const prependStartedAt = performance.now();
    view.rerender(
      <MobileConversation
        messages={[
          ...Array.from({ length: 50 }, (_, index) => ({
            id: `older-${index}`,
            role: index % 2 === 0 ? "user" as const : "assistant" as const,
            text: `Older history ${index}`,
          })),
          ...messages,
        ]}
        busy={false}
        workspaceEnabled
        hasActiveConversation
        historyHasMore={false}
        loadingOlderHistory={false}
        onLoadOlder={() => {}}
       
        onSpeak={onSpeak}
        onStopSpeaking={() => {}}
      />,
    );
    const prependUpdateMs = performance.now() - prependStartedAt;
    const speechButton = view.container.querySelector<HTMLButtonElement>(
      "button[aria-label='Read message aloud']",
    );
    expect(speechButton).toBeTruthy();
    const interactionStartedAt = performance.now();
    fireEvent.click(speechButton!);
    const interactionMs = performance.now() - interactionStartedAt;

    console.log(JSON.stringify({
      surface: "mobile",
      messages: 10_000,
      renderMs,
      streamingUpdateMs,
      prependUpdateMs,
      interactionMs,
      nodeCount,
    }));

    expect(view.container.querySelector("[data-transcript-mode='virtualized']")).toBeTruthy();
    // It opens on the newest 40 rows, each with its own actions, however long the history is.
    expect(nodeCount).toBeLessThanOrEqual(650);
    expect(renderMs).toBeLessThan(500);
    expect(streamingUpdateMs).toBeLessThan(150);
    expect(prependUpdateMs).toBeLessThan(150);
    expect(interactionMs).toBeLessThan(50);
    expect(onSpeak).toHaveBeenCalledOnce();
  }, 30_000);
});
