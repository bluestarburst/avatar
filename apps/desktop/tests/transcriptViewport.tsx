import { render } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { VirtuosoMockContext } from "react-virtuoso";
import { vi } from "vitest";

/** Happy DOM has no layout. Supply measurements while retaining the real virtualizer. */
export function TranscriptViewport({ children }: { children: ReactNode }) {
  return <VirtuosoMockContext.Provider value={{ viewportHeight: 800, itemHeight: 80 }}>
    {children}
  </VirtuosoMockContext.Provider>;
}

export function renderTranscript(ui: ReactElement) {
  return render(ui, { wrapper: TranscriptViewport });
}

export function mockTranscriptViewport() {
  const boundingRect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
    return this.dataset.testid === "virtuoso-scroller"
      ? new DOMRect(0, 0, 1000, 800)
      : boundingRect.call(this);
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function(this: HTMLElement) {
    return this.dataset.testid === "virtuoso-scroller" ? 800 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function(this: HTMLElement) {
    if (this.dataset.testid !== "virtuoso-scroller") return 0;
    const list = this.querySelector<HTMLElement>('[data-testid="virtuoso-item-list"]');
    if (!list) return 800;
    // The native scroller must include virtual spacers or it clamps every long history to zero.
    return Math.max(800, (parseFloat(list.style.paddingTop) || 0)
      + (parseFloat(list.style.paddingBottom) || 0) + list.children.length * 80);
  });
  vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function(this: HTMLElement, options: ScrollToOptions | number) {
    if (typeof options === "object") this.scrollTop = Math.max(0, options.top ?? this.scrollTop);
    this.dispatchEvent(new Event("scroll"));
  });
}
