// @vitest-environment happy-dom

import { cleanup, fireEvent, render as renderUI, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ConversationPart } from "@assistant/ui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationPanel } from "../src/components/ConversationPanel.js";
import { VirtuosoMockContext } from "react-virtuoso";
import type { ReactNode } from "react";
const render = (ui: ReactNode) => renderUI(ui, { wrapper: ({ children }) => <VirtuosoMockContext.Provider value={{ viewportHeight: 800, itemHeight: 80 }}>{children}</VirtuosoMockContext.Provider> });
import preservedFabricCatalog from "./fixtures/hermes-0.21.5-preserved-fabric-catalog-update.json";

const localReport = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock("../src/tauriBridge.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/tauriBridge.js")>(), loadNativeReport: localReport.load,
}));

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function(this: HTMLElement) { return this.dataset.testid === "virtuoso-scroller" ? 800 : 0; });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function(this: HTMLElement) { return this.dataset.testid === "virtuoso-scroller" ? 800 : 0; });
  vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function(this: HTMLElement, options: ScrollToOptions | number) {
  if (typeof options === "object") this.scrollTop = Math.max(0, options.top ?? this.scrollTop);
  this.dispatchEvent(new Event("scroll"));
}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("desktop canonical conversation parts", () => {
  it("keeps cancelled and legacy empty messages settled when a new reply starts", async () => {
    const messages = [
      { id: "cancelled", role: "assistant" as const, status: "cancelled" as const, text: "" },
      { id: "legacy-empty", role: "assistant" as const, text: "" },
      { id: "active", role: "assistant" as const, status: "pending" as const, text: "" },
    ];
    const { rerender } = render(<ConversationPanel messages={messages} streaming onSpeak={() => {}} onStopSpeaking={() => {}} />);
    expect(await screen.findByText("Responding")).toBeTruthy();
    rerender(<ConversationPanel messages={messages.map((message) => ({ ...message, status: "cancelled" as const }))} streaming onSpeak={() => {}} onStopSpeaking={() => {}} />);
    await waitFor(() => expect(screen.queryByText("Responding")).toBeNull());
  });

  it("streams a collapsible Thinking block separately from the final reply", async () => {
    const user = userEvent.setup();
    const onSpeak = vi.fn();
    const showReply = (thought: string, reply = "", showThinking = true) => <ConversationPanel
      messages={[{
        id: "assistant-message", role: "assistant", status: reply ? "final" : "streaming", text: reply,
        parts: [
          { ...base("thought", 1, reply ? "final" : "streaming"), kind: "reasoning", text: thought, collapsed: true },
          ...(reply ? [{ ...base("reply", 0, "final"), kind: "text" as const, text: reply }] : []),
        ],
      }]}
      streaming={!reply} showThinking={showThinking} onSpeak={onSpeak} onStopSpeaking={() => {}}
    />;
    const { rerender } = render(showReply("First thought"));
    const summary = await screen.findByText("Thinking");
    const details = summary.closest("details")!;
    expect(details.open).toBe(true);
    rerender(showReply("First thought and more"));
    expect(await screen.findByText("First thought and more")).toBeTruthy();
    await user.click(summary);
    expect(details.open).toBe(false);

    rerender(showReply("First thought and more", "Final reply"));
    const reply = await screen.findByText("Final reply");
    expect(details.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Read message aloud" }));
    expect(onSpeak).toHaveBeenCalledWith("assistant-message", "Final reply");
    rerender(showReply("First thought and more", "Final reply", false));
    expect(screen.queryByText("Thinking")).toBeNull();
    expect(screen.getByText("Final reply")).toBeTruthy();
  });

  it("renders normalized parts instead of the flattened fallback and wires response actions", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const onSpeak = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    render(
      <ConversationPanel
        messages={[
          {
            id: "user-message",
            role: "user",
            text: "Original prompt",
          },
          {
            id: "assistant-message",
            role: "assistant",
            status: "error",
            text: "Flattened fallback must not render",
            parts: canonicalParts(),
          },
        ]}
        streaming={false}
        onSpeak={onSpeak}
        onStopSpeaking={() => {}}
        onRetry={onRetry}
      />,
    );

    expect(await screen.findByRole("heading", { name: "Canonical desktop reply" })).toBeTruthy();
    expect(screen.queryByText("Flattened fallback must not render")).toBeNull();
    expect(screen.getByLabelText("typescript code")).toBeTruthy();
    expect(screen.queryByText("Desktop reasoning")).toBeNull();
    expect(screen.queryByRole("article", { name: "Tool: Browse page" })).toBeNull();
    expect(screen.queryByText("1 tool call")).toBeNull();
    expect(screen.queryByText("Saved tool output.")).toBeNull();
    expect(screen.getByRole("link", { name: /OpenRTC source/ })).toBeTruthy();
    expect(screen.getByText("Finalizing desktop response")).toBeTruthy();
    expect(screen.queryByText("A recoverable error occurred.")).toBeNull();
    expect(document.querySelector("[href^='javascript:']")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Copy response" }));
    expect(writeText).toHaveBeenCalledWith(
      "# Canonical desktop reply\n\n```ts\nconst desktop = true;\n```\n\n[blocked](javascript:alert(1))",
    );
    await user.click(screen.getByRole("button", { name: "Message failed" }));
    expect(await screen.findByText("A recoverable error occurred.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Regenerate" }));
    expect(onRetry).toHaveBeenCalledWith("assistant-message");
    await user.click(screen.getByRole("button", { name: "Read message aloud" }));
    expect(onSpeak).toHaveBeenCalledWith(
      "assistant-message",
      "# Canonical desktop reply\n\n```ts\nconst desktop = true;\n```\n\n[blocked](javascript:alert(1))",
    );
  });

  it.each(["tool", "text"] as const)("opens a %s report receipt through the host action and exposes an opening failure", async kind => {
    const user = userEvent.setup();
    const report = { assetId: "a".repeat(64), byteLength: 42, title: "findings.md" };
    const open = vi.fn().mockRejectedValueOnce(new Error("No Markdown application")).mockResolvedValueOnce(undefined);
    localReport.load.mockResolvedValue(new TextEncoder().encode("# Findings"));
    const part = { ...canonicalParts().find(part => part.kind === kind)!, resultReports: [report] };
    render(<ConversationPanel messages={[{id:"report-reply",role:"assistant",text:"The findings are ready.",status:"final",parts:[part]}]} streaming={false}
      onSpeak={() => {}} onStopSpeaking={() => {}} onOpenReport={open} />);
    expect(screen.queryByText("Saved tool output.")).toBeNull();
    await user.click(await screen.findByRole("button", {name:"Open"}));
    expect(open).toHaveBeenCalledWith(report);
    expect(screen.getByRole("alert").textContent).toContain("Could not open this report");
    await user.click(screen.getByRole("button", {name:"Open"}));
    expect(open).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.querySelector('[href^="file:"]')).toBeNull();
  });

  it("summarizes active work and approvals without exposing operational tool transcripts", () => {
    const tool = { ...canonicalParts().find((part) => part.kind === "tool")!, toolStatus: "running" as const };
    const message = { id: "active-assistant", role: "assistant" as const, text: "", status: "streaming" as const, parts: [tool] };
    const { rerender } = render(<section aria-label="Avatar chat"><ConversationPanel messages={[message]} streaming onSpeak={() => {}} onStopSpeaking={() => {}} /></section>);
    expect(screen.queryByText("Thinking")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Working on your request…");
    expect(screen.queryByRole("button", { name: /Browse page/ })).toBeNull();
    rerender(<ConversationPanel messages={[{ ...message, parts: [{ ...tool, toolStatus: "approval_required" as const }] }]} streaming onSpeak={() => {}} onStopSpeaking={() => {}} />);
    expect(screen.getByRole("status").textContent).toBe("Your approval is needed.");
    expect(document.querySelector("[data-live-tool-activity]")).toBeNull();

    rerender(<section aria-label="Avatar chat"><ConversationPanel messages={[{ ...message, status: "final", parts: [{ ...tool, toolStatus: "succeeded" as const }] }]} streaming={false} onSpeak={() => {}} onStopSpeaking={() => {}} /></section>);
    expect(document.querySelector("[data-live-tool-activity]")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("article", { name: "Tool: Browse page" })).toBeNull();
  });

  it("renders a computer result as readable text and its saved image", async () => {
    const tool = { ...canonicalParts().find((part) => part.kind === "tool")!, toolId: "computer_use", title: "Computer · Capture screen", resultText: "{'_multimodal': True, 'content': [{'type': 'text', 'text': \"capture mode=vision 3456x2234 app=screen window='Full screen (composited)'\"}, {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,abc'}}]}" };
    const saved = { ...tool, resultImages: [{ assetId: "a".repeat(64), mimeType: "image/png" as const, byteLength: 5 }] };
    render(<section aria-label="Avatar chat"><ConversationPanel messages={[{ id: "assistant-message", role: "assistant", status: "final", text: "", parts: [saved] }]} streaming={false} screenFrame={{ captureId: "capture", dataUrl: "data:image/png;base64,abc" }} loadToolResultImage={async () => "data:image/png;base64,saved"} onSpeak={() => {}} onStopSpeaking={() => {}} /></section>);
    fireEvent.click(screen.getByRole("button", { name: "View captured image" }));
    expect(screen.queryByText(/capture mode=vision/)).toBeNull();
    expect((await screen.findByAltText("Avatar result 1")).getAttribute("src")).toBe("data:image/png;base64,saved");
    expect(document.body.textContent).not.toContain("base64,abc");
  });

  it("keeps the assistant answer visible without exposing the internal Fabric catalog", () => {
    const tool = { ...canonicalParts().find((part) => part.kind === "tool")!,
      toolCallId: preservedFabricCatalog.toolCallId, title: "Fabric · Search tools",
      resultText: preservedFabricCatalog.content[0].content.text };
    render(<ConversationPanel messages={[{ id: "catalog-message", role: "assistant", status: "final", text: "I found the available capabilities.", parts: [tool] }]}
      streaming={false} onSpeak={() => {}} onStopSpeaking={() => {}} />);
    expect(screen.getByText("I found the available capabilities.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Fabric · Search tools/ })).toBeNull();
    expect(screen.queryByText(/descriptorDigest/)).toBeNull();
    expect(screen.queryByText(/nextCursor/)).toBeNull();
    expect(document.querySelector("[data-live-tool-activity]")).toBeNull();
  });
});

function canonicalParts(): ConversationPart[] {
  return [
    {
      ...base("text", 0, "final"),
      kind: "text",
      text: "# Canonical desktop reply\n\n```ts\nconst desktop = true;\n```\n\n[blocked](javascript:alert(1))",
    },
    {
      ...base("reasoning", 1, "final"),
      kind: "reasoning",
      text: "Desktop reasoning",
      collapsed: true,
    },
    {
      ...base("tool", 2, "final"),
      kind: "tool",
      toolCallId: "call-1",
      toolId: "browser.open",
      title: "Browse page",
      toolStatus: "succeeded",
      summary: "Page loaded.",
      resultText: "Saved tool output.",
      providerId: "browser-provider",
      fabricAuditId: "audit-1",
    },
    {
      ...base("source", 3, "final"),
      kind: "source",
      sourceId: "source-1",
      title: "OpenRTC source",
      url: "https://openrtc.dev/",
      snippet: "OpenRTC",
    },
    {
      ...base("status", 4, "final"),
      kind: "status",
      statusLabel: "Finalizing desktop response",
    },
    {
      ...base("error", 5, "error"),
      kind: "error",
      code: "recoverable",
      message: "A recoverable error occurred.",
      retryable: false,
    },
  ];
}

function base(
  partId: string,
  ordinal: number,
  status: ConversationPart["status"],
) {
  return {
    partId,
    messageId: "assistant-message",
    ordinal,
    status,
  };
}
