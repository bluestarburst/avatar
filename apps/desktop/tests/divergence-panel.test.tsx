// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { vi } from "vitest";
import type { ReplicatedMessageLike, TranscriptItem } from "@assistant/beautiful-ui/site/DivergenceTranscript";
import { ConversationPanel } from "../src/components/ConversationPanel.js";
import diverged from "../../../packages/core/tests/fixtures/replicated-transcript/diverged.json";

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

describe("desktop conversation panel divergence wiring", () => {
  it("renders a divergence item from the replicated projection and switches branches", async () => {
    const user = userEvent.setup();
    render(<ConversationPanel
      messages={[]}
      streaming={false}
      onSpeak={() => undefined}
      onStopSpeaking={() => undefined}
      transcript={{ items: (diverged as { items: TranscriptItem<ReplicatedMessageLike>[] }).items, viewingDeviceId: "dev-iphone" }}
    />);
    expect(document.querySelector("[data-transcript-total]")?.getAttribute("data-transcript-total")).toBe("3");
    expect(screen.getByText(/continued separately on Mac Studio, iPhone and ThinkPad/)).toBeTruthy();
    expect(screen.getByText(/Two-day version/)).toBeTruthy();
    await user.click(screen.getByRole("radio", { name: /Mac Studio/ }));
    expect(screen.getByText(/Add a food tour/)).toBeTruthy();
    expect(screen.queryByText(/Two-day version/)).toBeNull();
  });
});

describe("desktop transcript-mode paging", () => {
  it("pages older replicated items into view and keeps the anchor index for appended items", async () => {
    const { renderHook, act } = await import("@testing-library/react");
    const { useTranscriptWindow } = await import("../src/components/ConversationPanel.js");
    const items = Array.from({ length: 450 }, (_, index) => ({ key: `msg:${index}` }));
    const { result, rerender } = renderHook(({ list }) => useTranscriptWindow(list, 200), { initialProps: { list: items } });
    expect(result.current.items?.map(item => item.key)[0]).toBe("msg:250");
    expect(result.current.firstItemIndex).toBe(1_000_250);
    expect(result.current.hasOlder).toBe(true);
    // A new message at the end does not move the window start.
    rerender({ list: [...items, { key: "msg:450" }] });
    expect(result.current.firstItemIndex).toBe(1_000_250);
    expect(result.current.items).toHaveLength(201);
    act(() => result.current.loadOlder());
    expect(result.current.firstItemIndex).toBe(1_000_050);
    act(() => result.current.loadOlder());
    expect(result.current.firstItemIndex).toBe(1_000_000);
    expect(result.current.hasOlder).toBe(false);
    expect(result.current.items).toHaveLength(451);
  });
});
