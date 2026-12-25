// @vitest-environment happy-dom

import { act, cleanup, render, screen, within } from "@testing-library/react";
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

afterEach(cleanup);

type Item = TranscriptItem<ReplicatedMessageLike>;
const REASON = "The host restarted while this run was active. It was not replayed.";
const item = (messageId: string, nodeId: string, role: "user" | "assistant", text: string, failed = false): Item => ({
  kind: "message", key: `msg:${messageId}`,
  message: { messageId, nodeId, role, text, status: failed ? "error" : "final", parts: [
    ...(text ? [{ kind: "text", partId: "p0", ordinal: 0, status: "final", text }] : []),
    ...(failed ? [{ kind: "error", partId: "p1", ordinal: 1, status: "final", message: REASON, retryable: true }] : []),
  ] },
});
const question = "How did you find out?";
const failedTurn = (id: string, partial = "") => [item(id, id, "user", question), item(`${id}:reply`, id, "assistant", partial, true)];

function panel(items: Item[], props: Partial<Parameters<typeof ConversationPanel>[0]> = {}) {
  const last = items.at(-1);
  return <ConversationPanel streaming={false} onSpeak={() => undefined} onStopSpeaking={() => undefined}
    messages={last?.kind === "message" ? [{ id: last.message.messageId, role: last.message.role, text: last.message.text }] : []}
    transcript={{ items, viewingDeviceId: "pc" }} {...props} />;
}

describe("a failed message", () => {
  it("marks the prompt and keeps the reason behind the mark", async () => {
    const user = userEvent.setup();
    render(panel(failedTurn("t1"), { onRetry: vi.fn() }));
    expect(screen.queryByRole("article", { name: "assistant message" })).toBeNull();
    expect(screen.queryByText(REASON)).toBeNull();
    const mark = within(screen.getByRole("article", { name: "user message" })).getByRole("button", { name: "Message failed" });
    await user.hover(mark);
    expect(await screen.findByText(REASON)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Regenerate" })).toBeTruthy();
  });

  it("puts the new prompt in the old one's place, with no moment showing both or neither", async () => {
    const user = userEvent.setup();
    let recorded = () => {};
    const onRetry = vi.fn(() => new Promise<void>((resolve) => { recorded = resolve; }));
    const { rerender } = render(panel(failedTurn("t1"), { onRetry }));
    await user.click(screen.getByRole("button", { name: "Message failed" }));
    await user.click(await screen.findByRole("button", { name: "Regenerate" }));
    expect(onRetry).toHaveBeenCalledExactlyOnceWith("t1:reply");
    expect(screen.getAllByText(question)).toHaveLength(1);

    // The new prompt is in the log before the failed exchange has left it.
    rerender(panel([...failedTurn("t1"), item("t2", "t2", "user", question)], { onRetry }));
    expect(screen.getAllByText(question)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Message failed" })).toBeNull();

    await act(async () => recorded());
    rerender(panel([item("t2", "t2", "user", question), item("t2:reply", "t2", "assistant", "By asking Builder.")], { onRetry }));
    expect(screen.getAllByText(question)).toHaveLength(1);
    expect(screen.getByText("By asking Builder.")).toBeTruthy();
  });

  it("keeps the failed message when asking again fails", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn().mockRejectedValue(new Error("offline"));
    render(panel(failedTurn("t1"), { onRetry }));
    await user.click(screen.getByRole("button", { name: "Message failed" }));
    await user.click(await screen.findByRole("button", { name: "Regenerate" }));
    expect(screen.getByText(question)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Message failed" }));
    await user.click(await screen.findByRole("button", { name: "Regenerate" }));
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it("offers Regenerate only on the newest message", async () => {
    const user = userEvent.setup();
    render(panel([...failedTurn("t1"), item("t2", "t2", "user", "Hi"), item("t2:reply", "t2", "assistant", "Hello")], { onRetry: vi.fn() }));
    await user.click(screen.getByRole("button", { name: "Message failed" }));
    expect(await screen.findByText(REASON)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Regenerate" })).toBeNull();
  });

  it("keeps a partial answer on screen and marks it instead of the prompt", () => {
    render(panel(failedTurn("t1", "I asked Builder and"), { onRetry: vi.fn() }));
    expect(screen.getByText("I asked Builder and")).toBeTruthy();
    expect(within(screen.getByRole("article", { name: "assistant message" })).getByRole("button", { name: "Message failed" })).toBeTruthy();
    expect(within(screen.getByRole("article", { name: "user message" })).queryByRole("button", { name: "Message failed" })).toBeNull();
  });

  it("deletes the hidden failed reply together with its prompt", async () => {
    const user = userEvent.setup();
    const onDeleteMessages = vi.fn();
    render(panel(failedTurn("t1"), { onDeleteMessages }));
    await user.click(screen.getByRole("button", { name: "Delete message" }));
    await user.click(screen.getByRole("button", { name: "Confirm delete message" }));
    expect(onDeleteMessages).toHaveBeenCalledExactlyOnceWith(["t1", "t1:reply"]);
  });
});
