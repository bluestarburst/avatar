// @vitest-environment happy-dom

import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationTranscript } from "../src/components.js";

type Message = {
  id: string;
  role: "user" | "assistant";
};

let scrollToSpy: ReturnType<typeof vi.spyOn>;
let rectSpy: ReturnType<typeof vi.spyOn>;
let clientHeightSpy: ReturnType<typeof vi.spyOn>;
let scrollHeightSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  clientHeightSpy = vi.spyOn(HTMLElement.prototype, "clientHeight", "get")
    .mockImplementation(function (this: HTMLElement) {
      return this.getAttribute("role") === "region" ? 300 : 100;
    });
  scrollHeightSpy = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get")
    .mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute("role") !== "region") return 100;
      return this.querySelectorAll("[data-message-id]").length * 100;
    });
  scrollToSpy = vi.spyOn(HTMLElement.prototype, "scrollTo")
    .mockImplementation(function (
      this: HTMLElement,
      options?: ScrollToOptions | number,
      y?: number,
    ) {
      this.scrollTop = typeof options === "number"
        ? y ?? 0
        : options?.top ?? this.scrollTop;
    });
  rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement): DOMRect {
      const viewport = this.getAttribute("role") === "region"
        ? this
        : this.closest<HTMLElement>("[role='region']");
      const messageId = this.dataset.messageId;
      if (messageId && viewport) {
        const items = [...viewport.querySelectorAll<HTMLElement>("[data-message-id]")];
        const index = items.indexOf(this);
        return rect(index * 100 - viewport.scrollTop, 100);
      }
      if (this.getAttribute("role") === "region") return rect(0, 300);
      if (this.getAttribute("role") === "log" && viewport) {
        return rect(-viewport.scrollTop, viewport.scrollHeight);
      }
      return rect(0, 0);
    });
});

afterEach(() => {
  cleanup();
  scrollToSpy.mockRestore();
  rectSpy.mockRestore();
  clientHeightSpy.mockRestore();
  scrollHeightSpy.mockRestore();
});

describe("AI Elements message scroller anchors", () => {
  it("starts at the live edge and preserves the visible message when older history is prepended", async () => {
    const messages = fixture(6);
    const view = render(transcript(messages));
    const viewport = view.getByRole("region", { name: "Messages" });

    await waitFor(() => expect(viewport.scrollTop).toBe(300));

    viewport.scrollTop = 200;
    fireEvent.wheel(viewport);
    fireEvent.scroll(viewport);
    const visibleMessage = view.container.querySelector<HTMLElement>(
      "[data-message-id='message-2']",
    )!;
    expect(visibleMessage.getBoundingClientRect().top).toBe(0);

    view.rerender(transcript([...fixture(2, "older"), ...messages]));

    await waitFor(() => expect(viewport.scrollTop).toBe(400));
    expect(visibleMessage.getBoundingClientRect().top).toBe(0);
  });
});

function transcript(items: readonly Message[]) {
  return (
    <ConversationTranscript
      items={items}
      getItemKey={(item) => item.id}
      isItemAnchor={(item) => item.role === "user"}
      virtualizationThreshold={Number.POSITIVE_INFINITY}
      renderItem={(item) => <p>{item.id}</p>}
    />
  );
}

function fixture(count: number, prefix = "message"): Message[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index}`,
    role: index % 2 === 0 ? "user" : "assistant",
  }));
}

function rect(top: number, height: number): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    left: 0,
    right: 400,
    bottom: top + height,
    width: 400,
    height,
    toJSON: () => ({}),
  };
}
