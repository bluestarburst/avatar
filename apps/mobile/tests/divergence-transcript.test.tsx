// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReplicatedMessageLike, TranscriptItem } from "@assistant/beautiful-ui/site/DivergenceTranscript";
import { MobileConversation } from "../src/MobileApp.js";
import single from "../../../packages/core/tests/fixtures/replicated-transcript/single.json";
import diverged from "../../../packages/core/tests/fixtures/replicated-transcript/diverged.json";
import converged from "../../../packages/core/tests/fixtures/replicated-transcript/converged.json";

afterEach(cleanup);

type Item = TranscriptItem<ReplicatedMessageLike>;
const props = { busy: false, hasActiveConversation: true, loadingOlderHistory: false,
  messages: [], onLoadOlder() {}, onSpeak() {}, onStopSpeaking() {} };
const transcript = (fixture: unknown, viewingDeviceId?: string) => ({ items: (fixture as { items: Item[] }).items, viewingDeviceId });
const articles = () => screen.queryAllByRole("article").map((node) => node.textContent ?? "");

describe("mobile divergence transcript", () => {
  it("renders a single conversation without a notice", () => {
    render(<MobileConversation {...props} transcript={transcript(single)} />);
    expect(articles()).toHaveLength(4);
    expect(screen.queryByRole("radiogroup")).toBeNull();
  });

  it("shows the notice and switches branches by touch-sized radio buttons", async () => {
    const user = userEvent.setup();
    render(<MobileConversation {...props} transcript={transcript(diverged, "dev-iphone")} />);
    expect(screen.getByText(/continued separately on Mac Studio, iPhone and ThinkPad/)).toBeTruthy();
    expect(articles().some((text) => text.includes("Two-day version"))).toBe(true);
    await user.click(screen.getByRole("radio", { name: /Mac Studio/ }));
    expect(articles().some((text) => text.includes("Add a food tour"))).toBe(true);
    expect(articles().some((text) => text.includes("Two-day version"))).toBe(false);
  });

  it("keeps the notice after convergence and renders the continuation once", () => {
    render(<MobileConversation {...props} transcript={transcript(converged, "dev-iphone")} />);
    expect(screen.getByRole("radiogroup")).toBeTruthy();
    expect(articles().filter((text) => text.includes("Go with the two-day plan"))).toHaveLength(1);
  });

  it("offers Ask again for an overtaken prompt", async () => {
    const user = userEvent.setup();
    const onAskAgain = vi.fn();
    const overtaken = structuredClone(diverged) as { items: Item[] };
    const division = overtaken.items.find((item) => item.kind === "divergence");
    if (division?.kind !== "divergence") throw new Error("fixture has no divergence");
    const prompt = division.divergence.branches[1]!.items[0]!;
    if (prompt.kind !== "message") throw new Error("fixture branch must start with a message");
    prompt.message.runState = "not_run_diverged";
    render(<MobileConversation {...props} transcript={transcript(overtaken, "dev-iphone")} onAskAgain={onAskAgain} />);
    await user.click(screen.getByRole("button", { name: "Ask again" }));
    expect(onAskAgain).toHaveBeenCalledWith(expect.objectContaining({ messageId: prompt.message.messageId }));
  });
});

describe("mobile transcript-mode virtualization", () => {
  it("counts replicated messages across branches against the 200-message threshold", async () => {
    const { transcriptMessageCount, MOBILE_VIRTUALIZATION_THRESHOLD } = await import("../src/MobileApp.js");
    expect(transcriptMessageCount(transcript(diverged).items)).toBeGreaterThan(transcript(diverged).items.length);
    const message = (transcript(single).items.find((item) => item.kind === "message"))!;
    const many: Item[] = Array.from({ length: MOBILE_VIRTUALIZATION_THRESHOLD + 1 }, (_, index) =>
      ({ ...message, key: `msg:${index}` }) as Item);
    const { container, unmount } = render(<MobileConversation {...props} transcript={{ items: many }} />);
    expect(container.querySelector("[data-transcript-mode]")?.getAttribute("data-transcript-mode")).toBe("virtualized");
    expect(container.querySelector("[data-transcript-total]")?.getAttribute("data-transcript-total")).toBe(String(many.length));
    unmount();
    render(<MobileConversation {...props} transcript={transcript(single)} />);
    expect(document.querySelector("[data-transcript-mode=virtualized]")).toBeNull();
  });
});
