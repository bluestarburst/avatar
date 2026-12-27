// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MobileConversation, type MobileConversationMessage } from "../src/MobileApp.js";

afterEach(cleanup);

const base = { busy: false, hasActiveConversation: true, onSpeak() {}, onStopSpeaking() {} };
const history: MobileConversationMessage[] = [
  { id: "u1", role: "user", text: "First line\nSecond line", status: "final" },
  { id: "a1", role: "assistant", text: "Done.", status: "final" },
];

/** happy-dom has no layout; give the transcript a scrollable size. */
function scrollable(region: HTMLElement, scrollHeight: number, clientHeight: number) {
  Object.defineProperty(region, "scrollHeight", { configurable: true, value: scrollHeight });
  Object.defineProperty(region, "clientHeight", { configurable: true, value: clientHeight });
}

describe("mobile conversation feed", () => {
  it("offers Scroll to latest message only away from the end, and returns there when pressed", () => {
    render(<MobileConversation {...base} messages={history} />);
    const region = screen.getByRole("region", { name: "Messages" });
    scrollable(region, 2000, 600);
    const scrollTo = vi.fn();
    region.scrollTo = scrollTo as typeof region.scrollTo;

    region.scrollTop = 1400;
    fireEvent.scroll(region);
    expect(screen.queryByRole("button", { name: "Scroll to latest message" })).toBeNull();

    region.scrollTop = 600;
    fireEvent.scroll(region);
    fireEvent.click(screen.getByRole("button", { name: "Scroll to latest message" }));

    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 2000 }));
    expect(screen.queryByRole("button", { name: "Scroll to latest message" })).toBeNull();
  });

  it("keeps a user's line breaks and holds reply actions until the reply settles", () => {
    const { rerender } = render(<MobileConversation {...base} busy messages={[
      history[0]!,
      { id: "a1", role: "assistant", text: "Working on", status: "streaming" },
    ]} />);

    expect(screen.getByText((_, node) => node?.textContent === "First line\nSecond line" && node.childElementCount === 0)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Copy response" })).toBeNull();

    rerender(<MobileConversation {...base} messages={history} />);
    expect(screen.getByRole("button", { name: "Copy response" })).toBeTruthy();
  });

  it("shows a message's actions when it is tapped and puts them away when something else is", () => {
    const onDeleteMessages = vi.fn();
    render(<MobileConversation {...base} messages={history} onDeleteMessages={onDeleteMessages} />);
    const reply = screen.getByRole("article", { name: "assistant message" });
    const actions = within(reply).getByRole("group", { name: "Message actions" });
    expect(actions.className).toContain("pointer-events-none");
    fireEvent.click(reply);
    expect(actions.className).not.toContain("pointer-events-none");
    fireEvent.click(within(reply).getByRole("button", { name: "Delete message" }));
    fireEvent.click(within(reply).getByRole("button", { name: "Confirm delete message" }));
    expect(onDeleteMessages).toHaveBeenCalledExactlyOnceWith(["a1"]);
    fireEvent.pointerDown(document.body);
    expect(actions.className).toContain("pointer-events-none");
  });

  it("shows a voice call as one line, and its messages on their own", () => {
    const messages: MobileConversationMessage[] = [...history,
      { id: "call:c1:u", role: "user", text: "Said aloud", status: "final" },
      { id: "call:c1:r:reply", role: "assistant", text: "Heard you", status: "final" },
      { id: "call-end:c1", role: "system", text: "Voice call lasted 9s", status: "final" }];
    const onOpenVoiceCall = vi.fn();
    const { rerender } = render(<MobileConversation {...base} messages={messages} onOpenVoiceCall={onOpenVoiceCall} />);
    expect(screen.queryByText("Said aloud")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Voice call lasted 9s. Open transcript" }));
    expect(onOpenVoiceCall).toHaveBeenCalledExactlyOnceWith("c1", "Voice call lasted 9s");
    rerender(<MobileConversation {...base} messages={messages} callId="c1" />);
    expect(screen.getAllByRole("article")).toHaveLength(2);
    expect(screen.getByText("Said aloud")).toBeTruthy();
    expect(screen.queryByText("Voice call lasted 9s")).toBeNull();
  });
});
