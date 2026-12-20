// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ConversationPart, ConversationToolPart } from "@assistant/ui";
import { afterEach, describe, expect, it } from "vitest";
import { BeautifulMessage, type BeautifulMessageData } from "@assistant/beautiful-ui/site/BeautifulMessage";

afterEach(cleanup);

describe("Beautiful UI tool timeline", () => {
  it("condenses only adjacent calls, in transcript order, with per-call keyboard disclosure", async () => {
    const user = userEvent.setup();
    render(view({ id: "reply", role: "assistant", status: "final", text: "", parts: [
      tool(0, "read", "Read notes", "succeeded"),
      tool(1, "test", "Run tests", "failed"),
      { partId: "between", messageId: "reply", ordinal: 2, status: "final", kind: "text", text: "Trying a fix." },
      tool(3, "edit", "Edit file", "succeeded"),
    ] }, false));

    const first = screen.getByRole("button", { name: /2 tool calls.*Run tests.*1 failed/ });
    const second = screen.getByRole("button", { name: /1 tool call.*Edit file.*Completed/ });
    const between = screen.getByText("Trying a fix.");
    expect(first.compareDocumentPosition(between) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(between.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText(/output of/)).toBeNull();

    first.focus();
    await user.keyboard("{Enter}");
    const read = screen.getByRole("button", { name: /^Read notes\s*Completed/ });
    const failed = screen.getByRole("button", { name: /^Run tests\s*Failed/ });
    expect(read.compareDocumentPosition(failed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    failed.focus();
    await user.keyboard(" ");
    expect(failed.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(/output of test/)).toBeTruthy();
    expect(screen.queryByText(/output of read/)).toBeNull();
  });

  it("keeps the companion chat's expanded call in place while the turn streams and commits", async () => {
    const user = userEvent.setup();
    const message = (status: "streaming" | "final", parts: ConversationPart[]): BeautifulMessageData =>
      ({ id: "reply", role: "assistant", status, text: "", parts });
    const { rerender } = render(view(message("streaming", [tool(0, "send", "Send email", "approval_required")]), true));

    const group = screen.getByRole("button", { name: /Tool activity.*1 tool call.*Approval needed/ });
    expect(group.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(/Send email/)).toBeNull();
    await user.click(group);
    await user.click(screen.getByRole("button", { name: /^Send email/ }));
    expect(screen.getByText(/output of send/)).toBeTruthy();

    rerender(view(message("final", [
      { ...tool(0, "send", "Send email", "succeeded"), partId: "committed-send" },
      tool(1, "log", "Record delivery", "succeeded"),
      { partId: "answer", messageId: "reply", ordinal: 2, status: "final", kind: "text", text: "Sent." },
    ]), true));

    expect(screen.getByRole("button", { name: /Tool activity.*2 tool calls.*Completed/ })).toBe(group);
    expect(group.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByRole("button", { name: /^Send email/ })).toHaveLength(1);
    expect(screen.getByRole("button", { name: /^Send email/ }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(/output of send/)).toBeTruthy();
    expect(screen.queryByText(/output of log/)).toBeNull();
  });
});

function view(message: BeautifulMessageData, conversational: boolean) {
  return <BeautifulMessage message={message} conversational={conversational} pending={false} speaking={false}
    onSpeak={() => {}} onStopSpeaking={() => {}} />;
}

function tool(ordinal: number, call: string, title: string, toolStatus: ConversationToolPart["toolStatus"]): ConversationToolPart {
  return { partId: `part-${call}`, messageId: "reply", ordinal, status: "final", kind: "tool", toolCallId: `call-${call}`,
    toolId: call, title, toolStatus, summary: null, resultText: `output of ${call}`, providerId: null, fabricAuditId: null };
}
