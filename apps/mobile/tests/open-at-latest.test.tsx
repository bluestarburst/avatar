// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MobileConversation } from "../src/MobileApp.js";

afterEach(cleanup);

function openChat() {
  render(<MobileConversation messages={[{ id: "reply", role: "assistant", text: "Latest reply", status: "final" }]}
    busy={false} hasActiveConversation onSpeak={vi.fn()} onStopSpeaking={vi.fn()} />);
  const chat = screen.getByRole("region", { name: "Messages" });
  let height = 2_000;
  Object.defineProperty(chat, "clientHeight", { value: 500 });
  Object.defineProperty(chat, "scrollHeight", { get: () => height });
  const scrollTo = (top: number) => { chat.scrollTop = top; fireEvent.scroll(chat); };
  scrollTo(1_500);
  return { scrollTo, growBy: (px: number) => { height += px; } };
}
const leftTheEnd = () => screen.queryByRole("button", { name: "Scroll to latest message" }) !== null;

it("keeps following the latest message when rows settle after the chat scrolled to it", () => {
  const { scrollTo, growBy } = openChat();
  growBy(300);
  scrollTo(1_500);
  expect(leftTheEnd()).toBe(false);
});

it("stops following when the reader scrolls up, also without touching the chat", () => {
  const { scrollTo } = openChat();
  scrollTo(900);
  expect(leftTheEnd()).toBe(true);
  scrollTo(1_500);
  expect(leftTheEnd()).toBe(false);
});
