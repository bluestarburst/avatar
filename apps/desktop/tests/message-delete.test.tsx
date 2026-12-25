// @vitest-environment happy-dom

import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReplicatedMessageLike, TranscriptItem } from "@assistant/beautiful-ui/site/DivergenceTranscript";
import { ConversationPanel } from "../src/components/ConversationPanel.js";

// happy-dom has no layout, so Virtuoso would render no rows. Render every row instead.
vi.mock("react-virtuoso", async () => {
  const { forwardRef } = await import("react");
  return {
    Virtuoso: forwardRef(function Virtuoso({ data, itemContent, computeItemKey }: {
      data: readonly unknown[];
      itemContent(index: number, item: unknown): React.ReactNode;
      computeItemKey(index: number, item: unknown): string;
    }, _ref) {
      return <div>{data.map((item, index) => <div key={computeItemKey(index, item)}>{itemContent(index, item)}</div>)}</div>;
    }),
  };
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const message = (messageId: string, role: "user" | "assistant", text: string): TranscriptItem<ReplicatedMessageLike> => ({
  kind: "message", key: `msg:${messageId}`,
  message: { messageId, nodeId: messageId, role, text, parts: [{ kind: "text", partId: "p0", text }], status: "final",
    createdAt: "2026-12-18T09:00:00.000Z" },
} as TranscriptItem<ReplicatedMessageLike>);

const items = [message("u1", "user", "What is on today?"), message("a1", "assistant", "An old task report")];

describe("deleting a chat message", () => {
  it("removes a recorded message only after the person confirms", async () => {
    const user = userEvent.setup();
    const onDeleteMessages = vi.fn();
    render(<ConversationPanel messages={[]} streaming={false} onSpeak={() => undefined} onStopSpeaking={() => undefined}
      transcript={{ items, viewingDeviceId: "pc" }} onDeleteMessages={onDeleteMessages} />);

    const reply = await screen.findByRole("article", { name: "assistant message" });
    await user.click(within(reply).getByRole("button", { name: "Delete message" }));
    await user.click(within(reply).getByRole("button", { name: "Keep message" }));
    expect(onDeleteMessages).not.toHaveBeenCalled();

    await user.click(within(reply).getByRole("button", { name: "Delete message" }));
    await user.click(within(reply).getByRole("button", { name: "Confirm delete message" }));
    expect(onDeleteMessages).toHaveBeenCalledExactlyOnceWith(["a1"]);

    const prompt = screen.getByRole("article", { name: "user message" });
    await user.click(within(prompt).getByRole("button", { name: "Delete message" }));
    await user.click(within(prompt).getByRole("button", { name: "Confirm delete message" }));
    expect(onDeleteMessages).toHaveBeenLastCalledWith(["u1"]);
  });

  it("offers no delete without a recorded transcript to remove it from", async () => {
    render(<ConversationPanel streaming={false} onSpeak={() => undefined} onStopSpeaking={() => undefined}
      messages={[{ id: "local", role: "assistant", text: "Not recorded yet", status: "final" }]} onDeleteMessages={vi.fn()} />);
    await screen.findByText("Not recorded yet");
    expect(screen.queryByRole("button", { name: "Delete message" })).toBeNull();
  });
});
