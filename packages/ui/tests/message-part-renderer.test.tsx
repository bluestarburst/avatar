// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MessagePartRenderer,
  type ConversationPart,
} from "../src/index.js";

afterEach(cleanup);

describe("MessagePartRenderer", () => {
  it("renders every canonical conversation part with explicit semantics", () => {
    render(
      <MessagePartRenderer
        parts={allParts()}
        fallbackText="This fallback must not duplicate the canonical text part."
      />,
    );

    expect(screen.getByText("Canonical answer")).toBeTruthy();
    const reasoning = screen.getByText("Reasoning").closest("details");
    expect(reasoning?.hasAttribute("open")).toBe(false);
    expect(screen.getByRole("article", { name: "Tool: Search the web" })).toBeTruthy();
    expect(screen.getByText("Approval needed")).toBeTruthy();
    const source = screen.getByRole("link", { name: /OpenRTC documentation/ });
    expect(source.getAttribute("href")).toBe("https://openrtc.dev/docs");
    expect(source.getAttribute("rel")).toContain("noopener");
    expect(screen.getByText("Preparing the final response")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Agent context was unavailable.");
    expect(document.querySelectorAll("[data-part-kind]")).toHaveLength(6);
    expect(screen.queryByText(/fallback must not duplicate/)).toBeNull();
  });

  it("renders safe GFM and code while blocking HTML, active images, and unsafe URLs", () => {
    const markdown = [
      "# Result",
      "",
      "- [x] done",
      "- [ ] next",
      "",
      "| Item | Value |",
      "| --- | --- |",
      "| Safe | yes |",
      "",
      "```ts",
      "const value = '<safe>';",
      "```",
      "",
      "[safe](https://example.com/path) [unsafe](javascript:alert(1))",
      "",
      "![tracker](https://tracker.invalid/pixel.png)",
      "",
      "<script>window.pwned = true</script>",
      "<a href=\"javascript:alert(2)\">raw unsafe</a>",
    ].join("\n");

    render(
      <MessagePartRenderer
        parts={[textPart(markdown)]}
      />,
    );

    expect(screen.getByRole("heading", { name: "Result" })).toBeTruthy();
    expect(screen.getByRole("table").closest("[role='region']")?.className).toContain("overflow-x-auto");
    expect(screen.getByLabelText("typescript code").textContent).toContain("const value");
    expect(screen.getByRole("link", { name: "safe" }).getAttribute("href"))
      .toBe("https://example.com/path");
    expect(screen.getByText("unsafe").closest("a")).toBeNull();
    expect(screen.getByText("Image omitted: tracker")).toBeTruthy();
    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector("script")).toBeNull();
    expect(document.querySelector("[href^='javascript:']")).toBeNull();
    expect(screen.getByText("raw unsafe").closest("a")).toBeNull();
  });

  it("provides accessible copy and retry actions", async () => {
    const user = userEvent.setup();
    const onCopy = vi.fn();
    const onRetry = vi.fn();
    render(
      <MessagePartRenderer
        parts={[textPart("**Copy this response.**")]}
        onCopy={onCopy}
        onRetry={onRetry}
      />,
    );

    const copy = screen.getByRole("button", { name: "Copy response" });
    const retry = screen.getByRole("button", { name: "Retry response" });

    await user.click(copy);
    expect(onCopy).toHaveBeenCalledWith("**Copy this response.**");
    expect(screen.getByRole("button", { name: "Response copied" })).toBeTruthy();
    await user.click(retry);
    expect(onRetry).toHaveBeenCalledOnce();
    expect(screen.getByRole("status").textContent).toContain("Retry requested.");
  });

  it("offers retry directly on retryable errors and never opens unsafe source schemes", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const parts: ConversationPart[] = [
      {
        ...base("unsafe-source", 0, "final"),
        kind: "source",
        sourceId: "unsafe-source",
        title: "Unsafe source",
        url: "javascript:alert(1)",
        snippet: null,
      },
      {
        ...base("retryable-error", 1, "error"),
        kind: "error",
        code: "host_unavailable",
        message: "The host disconnected.",
        retryable: true,
      },
    ];

    render(<MessagePartRenderer parts={parts} onRetry={onRetry} />);

    expect(screen.queryByRole("link", { name: /Unsafe source/ })).toBeNull();
    expect(screen.getByText("Unsafe source URL was not opened.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Retry response" }));
    expect(onRetry).toHaveBeenCalledOnce();
    expect(screen.getAllByRole("button", { name: "Retry response" })).toHaveLength(1);
  });
});

function allParts(): ConversationPart[] {
  return [
    textPart("## Canonical answer"),
    {
      ...base("reasoning", 1, "final"),
      kind: "reasoning",
      text: "Private chain summary",
      collapsed: true,
    },
    {
      ...base("tool", 2, "pending"),
      kind: "tool",
      toolCallId: "tool-call-1",
      toolId: "brave.search",
      title: "Search the web",
      toolStatus: "approval_required",
      summary: "Waiting for a human decision.",
      providerId: "brave-provider",
      fabricAuditId: "audit-1",
    },
    {
      ...base("source", 3, "final"),
      kind: "source",
      sourceId: "source-1",
      title: "OpenRTC documentation",
      url: "https://openrtc.dev/docs",
      snippet: "Protected channels and lifecycle ownership.",
    },
    {
      ...base("status", 4, "streaming"),
      kind: "status",
      statusLabel: "Preparing the final response",
    },
    {
      ...base("error", 5, "error"),
      kind: "error",
      code: "context_unavailable",
      message: "Agent context was unavailable.",
      retryable: false,
    },
  ];
}

function textPart(text: string): ConversationPart {
  return {
    ...base("text", 0, "final"),
    kind: "text",
    text,
  };
}

function base(
  partId: string,
  ordinal: number,
  status: ConversationPart["status"],
) {
  return {
    partId,
    messageId: "message-1",
    ordinal,
    status,
  };
}
