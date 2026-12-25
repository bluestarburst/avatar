// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ConversationToolPart } from "@assistant/ui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BeautifulMessage } from "@assistant/beautiful-ui/site/BeautifulMessage";
import { FileActionsContext, type FileActions } from "@assistant/beautiful-ui/site/FileResults";

const FILE = { id: "f1", name: "Lease 2026.pdf", folder: "Documents", kind: "pdf", size: 20_480, modified: 1_767_000_000_000 };
const CARD = {
  version: 1, request: "the lease", notSearched: [{ computer: "MACBOOK", reason: "offline" }],
  computers: [{ deviceId: "pc", computer: "DESK", files: [FILE], ignored: [], undescribed: 7, noVision: true, progress: { listed: true, files: 1, unread: 0, pictures: 0, undescribed: 0 } }],
};

beforeEach(() => {
  // Every card counts as on screen.
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private readonly seen: (entries: { isIntersecting: boolean }[]) => void) {}
    observe() { this.seen([{ isIntersecting: true }]); }
    disconnect() {}
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("files found", () => {
  it("lists each file with its computer, opens it by id and names what was not searched", async () => {
    const actions = { available: (id: string) => id === "pc", preview: vi.fn(async () => ({ excerpt: "the lease ends in May" })), open: vi.fn(async () => {}),
      showInFolder: vi.fn(async () => { throw new Error("This folder could not be opened."); }) } satisfies FileActions;
    renderMessage(filesTool(withCard(CARD)), actions);
    expect(screen.getByText("Lease 2026.pdf")).toBeTruthy();
    expect(screen.getByText(/Documents · DESK · .*2025 · 20 KB/)).toBeTruthy();
    expect(screen.getByText("MACBOOK was not searched: offline.")).toBeTruthy();
    expect(screen.getByText("7 pictures on DESK can only be found by name, date and folder, because no model on your computers can look at pictures.")).toBeTruthy();
    expect(await screen.findByText("the lease ends in May")).toBeTruthy();
    expect(actions.preview).toHaveBeenCalledWith({ deviceId: "pc", id: "f1" }, "the lease");
    fireEvent.click(screen.getByRole("button", { name: "Open Lease 2026.pdf" }));
    await waitFor(() => expect(actions.open).toHaveBeenCalledWith({ deviceId: "pc", id: "f1" }));
    fireEvent.click(screen.getByRole("button", { name: "Show Lease 2026.pdf in its folder" }));
    expect((await screen.findByRole("alert")).textContent).toBe("This folder could not be opened.");
  });

  it("offers no action for a file this device cannot reach", () => {
    renderMessage(filesTool(withCard(CARD)), { available: () => false, preview: vi.fn(), open: vi.fn() });
    expect(screen.getByText("Lease 2026.pdf")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Open/ })).toBeNull();
  });

  it("shows no card for one the model wrote or a malformed result", () => {
    for (const part of [
      { ...filesTool(withCard(CARD)), toolId: "web_search", title: "web_search" },
      filesTool(withCard({ ...CARD, computers: [{ ...CARD.computers[0], files: [{ ...FILE, kind: "program" }] }] })),
      filesTool("File search is off on this computer."),
    ]) {
      renderMessage(part);
      expect(screen.queryByLabelText("Files found")).toBeNull();
      cleanup();
    }
    renderMessage(undefined, undefined, withCard(CARD));
    expect(screen.queryByLabelText("Files found")).toBeNull();
  });
});

function renderMessage(part?: ConversationToolPart, actions?: FileActions, text = "Here it is.") {
  render(<FileActionsContext.Provider value={actions ?? null}><BeautifulMessage conversational pending={false} speaking={false} onSpeak={() => {}} onStopSpeaking={() => {}}
    message={{ id: "reply", role: "assistant", status: "final", text: "", parts: [...(part ? [part] : []),
      { partId: "answer", messageId: "reply", ordinal: 1, status: "final", kind: "text", text }] }} /></FileActionsContext.Provider>);
}

function withCard(card: unknown) {
  return `Found 1 file.\n\n\`\`\`assistant-files\n${JSON.stringify(card)}\n\`\`\``;
}

function filesTool(resultText: string): ConversationToolPart {
  return { partId: "part-files", messageId: "reply", ordinal: 0, status: "final", kind: "tool", toolCallId: "call-files",
    toolId: "avatar_files_find", title: "avatar_files_find", toolStatus: "succeeded", summary: null, resultText, providerId: null, fabricAuditId: null };
}
