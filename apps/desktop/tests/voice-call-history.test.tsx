// @vitest-environment happy-dom

import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReplicatedMessageLike, TranscriptItem } from "@assistant/beautiful-ui/site/DivergenceTranscript";
import { voiceCallEndId, voiceCallEndText, voiceCallMessageId } from "@assistant/beautiful-ui/site/voiceCalls";
import { ConversationPanel } from "../src/components/ConversationPanel.js";
import { WorkerStage } from "../src/components/WorkerThread.js";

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

const CALL = "0f8fad5b-d9cb-469f-a165-70867728950e";
const message = (messageId: string, role: "user" | "assistant" | "system", text: string, nodeId = messageId): TranscriptItem<ReplicatedMessageLike> => ({
  kind: "message", key: `msg:${messageId}`,
  message: { messageId, nodeId, role, text, parts: [{ kind: "text", partId: "p0", ordinal: 0, status: "final", text }], status: "final",
    createdAt: "2026-12-18T09:00:00.000Z" },
} as TranscriptItem<ReplicatedMessageLike>);

const said = voiceCallMessageId(CALL);
const answer = `${voiceCallMessageId(CALL)}:reply`;
const spoken = [message(said, "user", "What is the weather?"), message(answer, "assistant", "Sunny all day.", said)];
const end = message(voiceCallEndId(CALL), "system", voiceCallEndText(192_000));
const typed = [message("u1", "user", "Typed before"), message("a1", "assistant", "Typed answer")];

function stage(items: TranscriptItem<ReplicatedMessageLike>[], onDeleteMessages = vi.fn()) {
  const replication = { transcript: async () => ({ conversationId: "main", items }), subscribe: () => () => undefined };
  render(<WorkerStage conversationId="main" workers={[]} approval={null} projections={{}} replication={replication as never}
    messageActions={{ onSpeak: () => undefined, onStopSpeaking: () => undefined, onDeleteMessages }}>
    <ConversationPanel messages={[]} streaming={false} onSpeak={() => undefined} onStopSpeaking={() => undefined}
      transcript={{ items, viewingDeviceId: "pc" }} />
  </WorkerStage>);
  return onDeleteMessages;
}

describe("voice calls in the conversation", () => {
  it("shows a call as one line that opens what was said, and comes back", async () => {
    const user = userEvent.setup();
    const onDeleteMessages = stage([typed[0]!, typed[1]!, ...spoken, end, message("u2", "user", "Typed after")]);

    const marker = screen.getByRole("button", { name: "Voice call lasted 3m 12s. Open transcript" });
    expect(screen.queryByText("What is the weather?")).toBeNull();
    expect(screen.queryByText("Sunny all day.")).toBeNull();
    expect(screen.getByText("Typed after")).toBeTruthy();

    await user.click(marker);
    const call = await screen.findByRole("region", { name: "Voice call lasted 3m 12s" });
    expect(await within(call).findByText("What is the weather?")).toBeTruthy();
    const reply = within(call).getByRole("article", { name: "assistant message" });
    expect(within(reply).getByText("Sunny all day.")).toBeTruthy();
    expect(within(call).queryByText("Typed before")).toBeNull();
    await user.click(within(reply).getByRole("button", { name: "Delete message" }));
    await user.click(within(reply).getByRole("button", { name: "Confirm delete message" }));
    expect(onDeleteMessages).toHaveBeenCalledExactlyOnceWith([answer]);

    await user.click(screen.getByRole("button", { name: "Back to conversation" }));
    expect(screen.queryByRole("region", { name: "Voice call lasted 3m 12s" })).toBeNull();
    expect(document.activeElement).toBe(marker);
  });

  it("marks a call that has no recorded end, and drops one whose messages were all deleted", () => {
    stage([...spoken]);
    expect(screen.getByRole("button", { name: "Voice call. Open transcript" })).toBeTruthy();
    cleanup();
    stage([...typed, end]);
    expect(screen.queryByRole("button", { name: /Voice call/ })).toBeNull();
  });

  it.each([[400, "1s"], [59_400, "59s"], [60_000, "1m 0s"], [3_840_000, "1h 4m"]])("says %d ms as %s", (ms, text) => {
    expect(voiceCallEndText(ms)).toBe(`Voice call lasted ${text}`);
  });
});
