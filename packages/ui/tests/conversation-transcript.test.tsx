// @vitest-environment happy-dom

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const virtuosoHarness = vi.hoisted(() => ({
  latestProps: undefined as Record<string, any> | undefined,
  scrollToIndex: vi.fn(),
  autoscrollToBottom: vi.fn(),
}));

vi.mock("react-virtuoso", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-virtuoso")>();
  const React = await import("react");
  const Virtuoso = React.forwardRef(function MockVirtuoso(
    props: Record<string, any>,
    ref: React.ForwardedRef<unknown>,
  ) {
    virtuosoHarness.latestProps = props;
    React.useImperativeHandle(ref, () => ({
      autoscrollToBottom: virtuosoHarness.autoscrollToBottom,
      scrollToIndex: virtuosoHarness.scrollToIndex,
    }));
    const List = props.components?.List;
    const items = (props.data as unknown[]).slice(-12);
    const firstRenderedIndex = props.firstItemIndex + props.data.length - items.length;
    const children = items.map((item, index) =>
      React.createElement(
        React.Fragment,
        { key: props.computeItemKey(firstRenderedIndex + index, item, props.context) },
        props.itemContent(firstRenderedIndex + index, item, props.context),
      ));
    const list = List
      ? React.createElement(List, { context: props.context }, children)
      : React.createElement("div", null, children);
    return React.createElement("div", {
      role: props.role,
      "aria-label": props["aria-label"],
      "data-testid": props["data-testid"],
      onWheel: props.onWheel,
      onKeyDown: props.onKeyDown,
    }, list);
  });
  return { ...actual, Virtuoso };
});

import { ConversationTranscript } from "../src/components.js";

type TestMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
};

afterEach(() => {
  cleanup();
  virtuosoHarness.latestProps = undefined;
  virtuosoHarness.scrollToIndex.mockReset();
  virtuosoHarness.autoscrollToBottom.mockReset();
});

describe("ConversationTranscript", () => {
  it("starts at the latest user turn and anchors a newly appended user turn", () => {
    const messages = fixture(201);
    const view = renderTranscript(messages);
    const initialFirstItemIndex = virtuosoHarness.latestProps!.firstItemIndex as number;
    const lastUserIndex = findLastUserIndex(messages);

    expect(virtuosoHarness.latestProps!.initialTopMostItemIndex).toEqual({
      index: initialFirstItemIndex + lastUserIndex,
      align: "start",
      offset: -64,
    });

    const nextUser = { id: "new-user", role: "user" as const, text: "A new turn" };
    view.rerender(transcript([...messages, nextUser]));

    expect(virtuosoHarness.scrollToIndex).toHaveBeenLastCalledWith({
      index: initialFirstItemIndex + messages.length,
      align: "start",
      offset: -64,
      behavior: "auto",
    });
  });

  it("uses Virtuoso's firstItemIndex contract to preserve position across prepends", () => {
    const messages = fixture(201);
    const view = renderTranscript(messages);
    const initialFirstItemIndex = virtuosoHarness.latestProps!.firstItemIndex as number;
    virtuosoHarness.autoscrollToBottom.mockClear();

    const older = fixture(20, "older");
    view.rerender(transcript([...older, ...messages]));

    expect(virtuosoHarness.latestProps!.firstItemIndex).toBe(initialFirstItemIndex - older.length);
    expect(virtuosoHarness.autoscrollToBottom).not.toHaveBeenCalled();
    expect(virtuosoHarness.scrollToIndex).not.toHaveBeenCalled();
  });

  it("follows streaming growth only at the live edge and clears turn anchoring on user scroll", () => {
    const messages = fixture(201);
    const view = renderTranscript(messages);
    virtuosoHarness.autoscrollToBottom.mockClear();

    view.rerender(transcript([
      ...messages.slice(0, -1),
      { ...messages.at(-1)!, text: "streaming delta" },
    ]));
    expect(virtuosoHarness.autoscrollToBottom).toHaveBeenCalledOnce();

    act(() => virtuosoHarness.latestProps!.atBottomStateChange(false));
    virtuosoHarness.autoscrollToBottom.mockClear();
    fireEvent.wheel(view.getByRole("region", { name: "Messages" }));
    view.rerender(transcript([
      ...messages.slice(0, -1),
      { ...messages.at(-1)!, text: "another streaming delta" },
    ]));
    expect(virtuosoHarness.autoscrollToBottom).not.toHaveBeenCalled();
  });

  it("does not announce token-by-token streaming text", () => {
    const view = renderTranscript(fixture(201));
    const log = view.getByRole("log");
    expect(log.getAttribute("aria-live")).toBe("off");
    expect(log.getAttribute("aria-relevant")).toBe("additions");
  });
});

function renderTranscript(messages: readonly TestMessage[]) {
  return render(transcript(messages));
}

function transcript(messages: readonly TestMessage[]) {
  return (
    <ConversationTranscript
      items={messages}
      getItemKey={(message) => message.id}
      isItemAnchor={(message) => message.role === "user"}
      virtualizationThreshold={0}
      renderItem={(message) => <p>{message.text}</p>}
    />
  );
}

function fixture(count: number, prefix = "message"): TestMessage[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index}`,
    role: index % 2 === 0 ? "user" : "assistant",
    text: `Message ${index}`,
  }));
}

function findLastUserIndex(messages: readonly TestMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]!.role === "user") return index;
  }
  return -1;
}
