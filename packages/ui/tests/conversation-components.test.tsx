// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  Button,
  ConversationEmptyState,
  ConversationHeader,
  ConversationHistoryLoadMore,
  ConversationList,
  ConversationListItem,
  ConversationLoadingState,
  ConversationStateNotice,
  ConversationSyncBadge,
  deterministicConversationTitle,
  MessageDeliveryStatus,
} from "../src/index.js";

afterEach(cleanup);

describe("conversation presentation primitives", () => {

  it("presents explicit sync and queued states in a conversation header", () => {
    render(
      <ConversationHeader
        title="OpenRTC architecture"
        subtitle="Desktop host"
        syncState="queued"
        queuedCount={2}
      />,
    );

    expect(screen.getByRole("heading", { name: "OpenRTC architecture" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("2 queued");
  });

  it("allows sync labels to be tailored without hiding their status semantics", () => {
    const { rerender } = render(
      <ConversationSyncBadge state="offline" label="Reading cached history" />,
    );
    expect(screen.getByRole("status").textContent).toContain("Reading cached history");
    rerender(<ConversationSyncBadge state="syncing" />);
    expect(screen.getByRole("status").querySelector("svg")?.classList)
      .toContain("motion-safe:animate-spin");
  });

  it("reports message delivery states without relying on color", () => {
    const { rerender } = render(<MessageDeliveryStatus state="queued" />);
    expect(screen.getByRole("status").textContent).toContain("Queued");

    rerender(<MessageDeliveryStatus state="delivered" />);
    expect(screen.getByRole("status").textContent).toContain("Delivered");

    rerender(<MessageDeliveryStatus state="failed" label="Host rejected this message" />);
    expect(screen.getByRole("alert").textContent).toContain("Host rejected this message");
  });

  it("renders deterministic catalog and transcript loading placeholders", () => {
    const { container, rerender } = render(
      <ConversationLoadingState variant="catalog" rows={4} />,
    );
    expect(screen.getByRole("status", { name: "Loading conversations" }).getAttribute("aria-busy")).toBe("true");
    expect(container.querySelectorAll("[aria-hidden='true']")).toHaveLength(4);

    rerender(<ConversationLoadingState variant="transcript" rows={2} />);
    expect(screen.getByRole("status", { name: "Loading conversation history" })).toBeTruthy();
    expect(container.querySelectorAll("[aria-hidden='true']")).toHaveLength(2);
  });

  it("keeps offline, failure, and reset states explicit and recoverable", async () => {
    const user = userEvent.setup();
    const retry = vi.fn();
    const { rerender } = render(
      <ConversationStateNotice
        state="offline"
        action={<Button onClick={retry}>Try now</Button>}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain("Agent host offline");
    await user.click(screen.getByRole("button", { name: "Try now" }));
    expect(retry).toHaveBeenCalledOnce();

    rerender(<ConversationStateNotice state="failure" />);
    expect(screen.getByRole("alert").textContent).toContain("Conversation could not be loaded");

    rerender(<ConversationStateNotice state="reset" />);
    expect(screen.getByRole("status").textContent).toContain("Conversation view reset");

    rerender(<ConversationStateNotice state="syncing" />);
    expect(screen.getByRole("status").textContent).toContain("Syncing conversation history");

    rerender(<ConversationStateNotice state="queued" />);
    expect(screen.getByRole("status").textContent).toContain("Changes queued for the host");

    rerender(<ConversationStateNotice state="conflict" />);
    expect(screen.getByRole("status").textContent).toContain("Conversation changed on another device");
  });

  it("derives deterministic bounded first-prompt fallback titles", () => {
    expect(deterministicConversationTitle({
      title: "New conversation",
      titleSource: "fallback",
      latestPreview: "  Debug   the physical iOS pairing flow  ",
    })).toBe("Debug the physical iOS pairing flow");
    expect(deterministicConversationTitle({
      title: "User title",
      titleSource: "user",
      latestPreview: "Ignored prompt",
    })).toBe("User title");
    expect(deterministicConversationTitle({
      title: "New conversation",
      titleSource: "fallback",
      latestPreview: "A deliberately long first prompt that should be shortened at a stable word boundary for every client",
    })).toBe("A deliberately long first prompt that should be…");
    expect(deterministicConversationTitle({
      title: "New conversation",
      titleSource: "fallback",
      latestPreview: "",
      latestMessageOrdinal: "2",
    })).toBe("Untitled chat");
  });

  it("renders an actionable empty state without a fake transcript message", async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn();
    render(
      <ConversationEmptyState
        title="No conversations yet"
        description="Create a conversation on this host."
        action={<Button onClick={onCreate}>New conversation</Button>}
      />,
    );

    expect(screen.getByRole("heading", { name: "No conversations yet" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "New conversation" }));
    expect(onCreate).toHaveBeenCalledOnce();
  });

  it("keeps older-history loading and terminal states screen-reader visible", async () => {
    const user = userEvent.setup();
    const onLoad = vi.fn();
    const { rerender } = render(
      <ConversationHistoryLoadMore onClick={onLoad} />,
    );

    await user.click(screen.getByRole("button", { name: "Load older messages" }));
    expect(onLoad).toHaveBeenCalledOnce();

    rerender(<ConversationHistoryLoadMore loading />);
    expect((screen.getByRole("button", { name: "Loading older messages" }) as HTMLButtonElement).disabled).toBe(true);

    rerender(<ConversationHistoryLoadMore hasMore={false} />);
    expect(screen.getByText("Beginning of conversation")).toBeTruthy();
  });

});
