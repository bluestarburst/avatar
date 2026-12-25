// @vitest-environment happy-dom

import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { openReceivedReport } from "../src/resultReports.js";
import type { ConversationPart } from "@assistant/ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MobileConversation,
  type MobileConversationMessage,
} from "../src/MobileApp.js";

afterEach(cleanup);

describe("mobile canonical conversation parts", () => {
  it("downloads a verified Markdown copy from the report action and shows authorization failures", async () => {
    const user = userEvent.setup();
    const bytes = new TextEncoder().encode("# Findings\n\nVerified result.\n");
    const assetId = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      (byte) => byte.toString(16).padStart(2, "0")).join("");
    const report = { assetId, byteLength: bytes.length, title: "findings.md" };
    let downloaded: { name: string; href: string } | undefined;
    let blob: Blob | undefined;
    const create = vi.spyOn(URL, "createObjectURL").mockImplementation((value) => { blob = value as Blob; return "blob:verified-report"; });
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function () { downloaded = { name: this.download, href: this.href }; });
    const props = { busy: false, hasActiveConversation: true,
      loadingOlderHistory: false, onLoadOlder() {}, onSpeak() {}, onStopSpeaking() {},
      messages: [{ id: "completion", role: "assistant" as const, status: "final" as const, text: "I verified the result.",
        parts: [{ kind: "text" as const, partId: "completion-report", messageId: "completion", ordinal: 0,
          status: "final" as const, text: "I verified the result.", resultReports: [report] }] }] };
    try {
      const { rerender } = render(<MobileConversation {...props} onOpenReport={(value) => openReceivedReport(value, bytes, () => {})} />);
      await user.click(screen.getByRole("button", { name: "Open" }));
      await vi.waitFor(() => expect(downloaded).toEqual({ name: "findings.md", href: "blob:verified-report" }));
      expect(await blob!.text()).toBe("# Findings\n\nVerified result.\n");
      rerender(<MobileConversation {...props} onOpenReport={(value) => openReceivedReport(value, bytes, () => { throw new Error("Report authorization was retired."); })} />);
      await user.click(screen.getByRole("button", { name: "Open" }));
      expect((await screen.findByRole("alert")).textContent).toContain("Could not open this report");
      expect(create).toHaveBeenCalledTimes(1);
    } finally { click.mockRestore(); create.mockRestore(); revoke.mockRestore(); }
  });

  it("shows a message to other agents as one line with each worker's status, without receipts or reports", () => {
    const sent = (ordinal: number, deliveryId: string, profileId: string) => ({ ...base(`call-${ordinal}`, ordinal, "final"),
      kind: "tool" as const, toolCallId: `call-${ordinal}`, toolId: "message_agent", title: "message_agent",
      toolStatus: "succeeded" as const, summary: "", resultText: JSON.stringify({ messageAgent: [{ profileId, deliveryId }] }) });
    const said = (ordinal: number, text: string) => ({ ...base(`text-${ordinal}`, ordinal, "final"), kind: "text" as const, text });
    const thread = (title: string, runs: { runId: string; state: string; errorCode: null }[] = [], latestRunState = "idle") =>
      ({ conversation: { title, latestRunState }, runs, approvals: [] });
    const projections = {
      research: thread("Research"),
      builder: thread("Builder"),
      "assistant-companion:task:a": thread("Task a", [{ runId: "bot:dm-research", state: "complete", errorCode: null }], "complete"),
      "assistant-companion:task:b": thread("Task b", [{ runId: "bot:dm-build", state: "error", errorCode: null }], "error"),
    } as unknown as NonNullable<Parameters<typeof MobileConversation>[0]["projections"]>;
    const view = render(<MobileConversation busy={false} hasActiveConversation loadingOlderHistory={false}
      onLoadOlder={() => {}} onSpeak={() => {}} onStopSpeaking={() => {}} projections={projections} messages={[
        { id: "mobile-assistant", role: "assistant", status: "final", text: "Asking now. They are on it.",
          parts: [said(0, "Asking now."), sent(1, "dm-research", "research"), sent(2, "dm-build", "builder"), said(3, "They are on it.")] },
        { id: "task-report:a", role: "system", status: "final", text: "Task a: finished\n\nThe whole worker finding" },
      ]} />);

    const marker = screen.getByRole("group", { name: "Agent messages" });
    expect(marker.textContent).toBe("MessagedResearchFinishedandBuilderFailed");
    expect(screen.getByText("Asking now.").compareDocumentPosition(marker) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(marker.compareDocumentPosition(screen.getByText("They are on it.")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(view.container.textContent).not.toMatch(/dm-research|messageAgent|message_agent|whole worker finding|tool call/);
  });

  it("loads saved tool images inline and retries once the canonical message is final", async () => {
    const user = userEvent.setup();
    const image = { assetId: "a".repeat(64), mimeType: "image/png" as const, byteLength: 8 };
    const loader = vi.fn().mockResolvedValueOnce(null).mockResolvedValue("data:image/png;base64,iVBORw0KGgo=");
    const parts = canonicalParts().filter((part) => part.kind === "tool").map((part) => ({ ...part, resultImages: [image] }));
    const props = { busy: false, hasActiveConversation: true,
      loadingOlderHistory: false, onLoadOlder() {}, onSpeak() {}, onStopSpeaking() {},
      loadToolResultImage: loader };
    const message: MobileConversationMessage = { id: "mobile-assistant", role: "assistant", status: "pending", text: "", parts };
    const { rerender } = render(<MobileConversation {...props} messages={[message]} />);
    expect(loader).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "View captured image" }));
    await screen.findByText("Saved image unavailable on this device.");
    rerender(<MobileConversation {...props} messages={[{ ...message, status: "final" }]} />);
    expect(await screen.findByRole("img", { name: "Avatar result 1" })).toBeTruthy();
    expect(loader).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/iVBORw/)).toBeNull();
  });

  it("keeps cancelled and legacy empty messages settled when a new reply starts", () => {
    const messages: MobileConversationMessage[] = [
      { id: "cancelled", role: "assistant", status: "cancelled", text: "" },
      { id: "legacy-empty", role: "assistant", text: "" },
      { id: "active", role: "assistant", status: "pending", text: "" },
    ];
    const props = { busy: true, hasActiveConversation: true,
      loadingOlderHistory: false, onLoadOlder() {}, onSpeak() {}, onStopSpeaking() {} };
    const { rerender } = render(<MobileConversation {...props} messages={messages} />);
    expect(screen.getAllByText("Responding")).toHaveLength(1);
    rerender(<MobileConversation {...props} messages={messages.map((message) => ({ ...message, status: "cancelled" }))} />);
    expect(screen.queryByText("Responding")).toBeNull();
  });

  it("uses touch-sized fine-tune controls and drafts the selected layout", async () => {
    const user = userEvent.setup();
    const onRecommendationDraft = vi.fn();
    render(<MobileConversation
      messages={[{
        id: "mobile-fine-tune",
        role: "assistant",
        status: "final",
        text: `\`\`\`assistant-fine-tune\n${JSON.stringify({
          title: "Card layout",
          optionLabel: "Density",
          fields: [
            { key: "width", label: "Width", value: 300, min: 100, max: 600, step: 10, suffix: "px" },
            { key: "radius", label: "Radius", value: 12, min: 0, max: 32, step: 2, suffix: "px" },
          ],
          options: ["Compact", "Spacious"],
        })}\n\`\`\``,
      }]}
      busy={false}
      hasActiveConversation
      loadingOlderHistory={false}
      onLoadOlder={() => {}}
     
      onSpeak={() => {}}
      onStopSpeaking={() => {}}
      onRecommendationDraft={onRecommendationDraft}
    />);
    const layout = screen.getByRole("button", { name: "col layout" });
    expect(layout.className).toContain("min-h-11");
    await user.click(layout);
    await user.click(screen.getByRole("button", { name: "Add settings to draft" }));
    expect(onRecommendationDraft).toHaveBeenCalledWith(expect.stringContaining("column layout"));
  });

  it("offers touch-sized selection actions for host reply text", async () => {
    const user = userEvent.setup();
    const onDraft = vi.fn();
    render(<MobileConversation
      messages={[{ id: "mobile-selection", role: "assistant", status: "final", text: "A useful answer." }]}
      busy={false}
      hasActiveConversation
      loadingOlderHistory={false}
      onLoadOlder={() => {}}
     
      onSpeak={() => {}}
      onStopSpeaking={() => {}}
      onRecommendationDraft={onDraft}
    />);
    const range = document.createRange();
    range.selectNodeContents(screen.getByText("A useful answer."));
    range.getBoundingClientRect = () => ({ top: 100, bottom: 120, left: 20, right: 180, width: 160, height: 20, x: 20, y: 100, toJSON: () => ({}) });
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    act(() => { document.dispatchEvent(new Event("selectionchange")); });
    const button = screen.getByRole("button", { name: "Improve" });
    expect(button.className).toContain("min-h-11");
    await user.click(button);
    expect(onDraft).toHaveBeenCalledWith(expect.stringContaining("A useful answer."));
    window.getSelection()?.removeAllRanges();
  });

  it("renders host-authored records in the shared read-only table", () => {
    render(<MobileConversation
      messages={[{
        id: "mobile-records",
        role: "assistant",
        status: "final",
        text: `\`\`\`assistant-records-table\n${JSON.stringify({
          title: "Host results",
          columns: ["File", "Folder"],
          rows: [["notes.md", "Projects"]],
        })}\n\`\`\``,
      }]}
      busy={false}
      hasActiveConversation
      loadingOlderHistory={false}
      onLoadOlder={() => {}}
     
      onSpeak={() => {}}
      onStopSpeaking={() => {}}
    />);
    expect(screen.getByRole("table").textContent).toContain("notes.md");
    expect(screen.queryByText("Aurora Scoops — Reykjavík")).toBeNull();
  });

  it("offers the same agent-authored recommendation draft action as desktop", async () => {
    const user = userEvent.setup();
    const onRecommendationDraft = vi.fn();
    render(<MobileConversation
      messages={[{
        id: "mobile-recommendation",
        role: "assistant",
        status: "final",
        text: `\`\`\`assistant-recommendation\n${JSON.stringify({
          title: "Next step",
          options: [{ title: "Review", detail: "Check the changes first.", draft: "Show me the changes." }],
        })}\n\`\`\``,
      }]}
      busy={false}
      hasActiveConversation
      loadingOlderHistory={false}
      onLoadOlder={() => {}}
     
      onSpeak={() => {}}
      onStopSpeaking={() => {}}
      onRecommendationDraft={onRecommendationDraft}
    />);
    await user.click(screen.getByRole("button", { name: "Add to draft" }));
    expect(onRecommendationDraft).toHaveBeenCalledExactlyOnceWith("Show me the changes.");
  });

  it("shows a live Hermes capture in the same Agent Screen component as desktop", () => {
    const dataUrl = "data:image/png;base64,aGVsbG8=";
    render(<MobileConversation
      messages={[]}
      screenFrame={{ conversationId: "chat", runId: "run", captureId: "capture", dataUrl }}
      busy
      hasActiveConversation
      loadingOlderHistory={false}
      onLoadOlder={() => {}}
     
      onSpeak={() => {}}
      onStopSpeaking={() => {}}
    />);
    const card = document.querySelector('[data-floating-agent-screen][data-hermes-capture="capture"]');
    expect(card?.querySelector("img")?.getAttribute("src")).toBe(dataUrl);
    expect(screen.queryByText("Hermes's screen")).toBeNull();
  });

  it("keeps a computer capture inline with its tool result while the screen floats", async () => {
    const user = userEvent.setup();
    const dataUrl = "data:image/png;base64,aGVsbG8=";
    const tool: ConversationPart = {
      ...base("capture", 0, "final"), kind: "tool", toolCallId: "capture-call",
      toolId: "computer_use", title: "Computer · Capture screen", toolStatus: "succeeded",
      summary: null, resultText: "{'_multimodal': True, 'content': [{'type': 'text', 'text': \"capture mode=vision 3456x2234 app=screen window='Full screen (composited)'\"}, {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,abc'}}]}",
      resultImages: [{ assetId: "a".repeat(64), mimeType: "image/png", byteLength: 5 }],
      providerId: null, fabricAuditId: null,
    };
    render(<MobileConversation
      messages={[{ id: "mobile-capture", role: "assistant", status: "final", text: "", parts: [tool] }]}
      screenFrame={{ conversationId: "chat", runId: "run", captureId: "capture", dataUrl }}
      loadToolResultImage={async () => dataUrl}
      busy={false} hasActiveConversation loadingOlderHistory={false}
      onLoadOlder={() => {}} onSpeak={() => {}} onStopSpeaking={() => {}}
    />);
    await user.click(screen.getByRole("button", { name: "View captured image" }));
    expect(screen.queryByText(/capture mode=vision/)).toBeNull();
    expect((await screen.findByAltText("Avatar result 1")).getAttribute("src")).toBe(dataUrl);
    expect(document.body.textContent).not.toContain("base64,abc");
    expect(document.querySelector("[data-floating-agent-screen]")).toBeTruthy();
  });

  it("does not attach the previous live capture to a failed or reference-less tool result", async () => {
    const user = userEvent.setup();
    const parts: ConversationPart[] = ["succeeded", "failed"].map((status, index) => ({
      ...base(`capture-${index}`, index, "final"), kind: "tool", toolCallId: `capture-call-${index}`,
      toolId: "computer_use", title: `Capture ${index}`, toolStatus: status as "succeeded" | "failed",
      summary: null, resultText: status === "failed" ? "No matching window" : "Older capture without a surviving image reference",
      providerId: null, fabricAuditId: null,
    }));
    render(<MobileConversation
      messages={[{ id: "missing-captures", role: "assistant", status: "final", text: "", parts }]}
      screenFrame={{ conversationId: "chat", runId: "run", captureId: "previous-capture", dataUrl: "data:image/png;base64,aGVsbG8=" }}
      busy={false} hasActiveConversation loadingOlderHistory={false}
      onLoadOlder={() => {}} onSpeak={() => {}} onStopSpeaking={() => {}}
    />);
    expect(screen.queryByRole("button", { name: "View captured image" })).toBeNull();
    expect(screen.queryByAltText("Avatar result 1")).toBeNull();
    expect(document.querySelector("[data-floating-agent-screen] img")).toBeTruthy();
  });

  it("renders all normalized part kinds and preserves copy, retry, and local speech actions", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const onSpeak = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const messages: MobileConversationMessage[] = [
      {
        id: "mobile-user",
        role: "user",
        text: "Original mobile prompt",
      },
      {
        id: "mobile-assistant",
        role: "assistant",
        status: "error",
        text: "Flattened mobile fallback must not render",
        parts: canonicalParts(),
      },
    ];

    render(
      <MobileConversation
        messages={messages}
        busy={false}
        workspaceEnabled
        hasActiveConversation
        historyHasMore={false}
        loadingOlderHistory={false}
        onLoadOlder={() => {}}
       
        onSpeak={onSpeak}
        onStopSpeaking={() => {}}
        onRetry={onRetry}
      />,
    );

    expect(screen.getByRole("heading", { name: "Canonical mobile reply" })).toBeTruthy();
    expect(screen.queryByText("Flattened mobile fallback must not render")).toBeNull();
    expect(screen.getByLabelText("json code")).toBeTruthy();
    expect(screen.queryByText("Mobile reasoning")).toBeNull();
    expect(screen.queryByText("Thinking")).toBeNull();
    expect(screen.queryByRole("article", { name: "Tool: Search locally" })).toBeNull();
    expect(screen.queryByText("Saved mobile tool result.")).toBeNull();
    expect(screen.getByRole("link", { name: /Mobile source/ })).toBeTruthy();
    expect(screen.getByText("Finalizing mobile response")).toBeTruthy();
    expect(screen.queryByText("Mobile response was interrupted.")).toBeNull();
    expect(document.querySelector("[href^='javascript:']")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Copy response" }));
    expect(writeText).toHaveBeenCalledWith(
      "# Canonical mobile reply\n\n```json\n{\"mobile\":true}\n```\n\n[blocked](data:text/html,bad)",
    );
    await user.click(screen.getByRole("button", { name: "Message failed" }));
    expect(await screen.findByText("Mobile response was interrupted.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Regenerate" }));
    expect(onRetry).toHaveBeenCalledWith("mobile-assistant");
    const speech = screen.getByRole("button", { name: "Read message aloud" });
    expect(speech.className).toContain("min-h-11");
    await user.click(speech);
    expect(onSpeak).toHaveBeenCalledWith(
      "mobile-assistant",
      "# Canonical mobile reply\n\n```json\n{\"mobile\":true}\n```\n\n[blocked](data:text/html,bad)",
    );
  });
});

function canonicalParts(): ConversationPart[] {
  return [
    {
      ...base("mobile-text", 0, "final"),
      kind: "text",
      text: "# Canonical mobile reply\n\n```json\n{\"mobile\":true}\n```\n\n[blocked](data:text/html,bad)",
    },
    {
      ...base("mobile-reasoning", 1, "streaming"),
      kind: "reasoning",
      text: "Mobile reasoning",
      collapsed: true,
    },
    {
      ...base("mobile-tool", 2, "final"),
      kind: "tool",
      toolCallId: "mobile-call",
      toolId: "search.local",
      title: "Search locally",
      toolStatus: "succeeded",
      summary: "Found a result.",
      resultText: "Saved mobile tool result.",
      providerId: "local-provider",
      fabricAuditId: "mobile-audit",
    },
    {
      ...base("mobile-source", 3, "final"),
      kind: "source",
      sourceId: "mobile-source",
      title: "Mobile source",
      url: "https://openrtc.dev/mobile",
      snippet: "Mobile clients render host-backed history.",
    },
    {
      ...base("mobile-status", 4, "final"),
      kind: "status",
      statusLabel: "Finalizing mobile response",
    },
    {
      ...base("mobile-error", 5, "error"),
      kind: "error",
      code: "interrupted",
      message: "Mobile response was interrupted.",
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
    messageId: "mobile-assistant",
    ordinal,
    status,
  };
}
