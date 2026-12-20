// @vitest-environment happy-dom

import { cleanup, fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ToolChips from "@assistant/beautiful-ui/primitives/ToolChips";
import { toolStepsForParts } from "@assistant/beautiful-ui/site/toolPresentation";
import { ConversationPanel } from "../src/components/ConversationPanel.js";
import { mockTranscriptViewport, renderTranscript as render } from "./transcriptViewport.js";

beforeEach(mockTranscriptViewport);
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("Beautiful UI computer-use viewer", () => {
  it("keeps the complete command and Hermes output readable in expanded tool chips", async () => {
    const inputText = "execute_code <<'PY'\nprint('proof')\nPY";
    render(<ToolChips live diffs={[]} steps={toolStepsForParts([
      { kind: "tool", partId: "script-tool", messageId: "script", ordinal: 0, status: "final", toolCallId: "code-1", toolId: "execute_code", title: "execute_code", toolStatus: "succeeded", summary: "Completed", inputText, resultText: "stdout: proof\nexit code: 0", providerId: null, fabricAuditId: null },
    ])} />);
    await userEvent.click(screen.getByRole("button", { name: /execute_code Completed/ }));
    expect(screen.getByText((_, element) => element?.textContent === "Command / arguments\n" + inputText).textContent).toContain(inputText);
    expect(screen.getByText((_, element) => element?.textContent === "Result / logs\nstdout: proof\nexit code: 0").textContent).toContain("exit code: 0");
  });

  it.each(["missing", "corrupt", "wrong-mime"])("shows an unavailable saved image without hiding readable results (%s)", async (failure) => {
    const image = { assetId: "a".repeat(64), mimeType: "image/png" as const, byteLength: 8 };
    const load = async () => {
      if (failure === "corrupt") throw new Error("Integrity check failed");
      return failure === "wrong-mime" ? "data:image/svg+xml;base64,private" : null;
    };
    render(<ConversationPanel messages={[{ id: "assistant", role: "assistant", text: "Captured", status: "final",
      parts: [{ kind: "tool", partId: "capture-part", messageId: "assistant", ordinal: 0, status: "final",
        toolCallId: "capture-call", toolId: "computer_use", title: "Capture screen", toolStatus: "succeeded",
        summary: null, resultText: "Readable capture result", providerId: null, fabricAuditId: null, resultImages: [image] }] }]}
      streaming={false} loadToolResultImage={load} onSpeak={() => {}} onStopSpeaking={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "View captured image" }));
    await screen.findByText("Saved image unavailable on this device.");
    expect(screen.getByText("Captured")).toBeTruthy();
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("reloads a saved tool image on expansion after the transcript remounts, without a live frame", async () => {
    const image = { assetId: "a".repeat(64), mimeType: "image/png" as const, byteLength: 8 };
    const load = vi.fn(async () => "data:image/png;base64,iVBORw0KGgo=");
    const props = { messages: [{ id: "assistant", role: "assistant" as const, text: "Captured", status: "final" as const,
      parts: [{ kind: "tool" as const, partId: "capture-part", messageId: "assistant", ordinal: 0,
        status: "final" as const, toolCallId: "capture-call", toolId: "computer_use", title: "Capture screen",
        toolStatus: "succeeded" as const, summary: "Captured", resultText: "A readable result", providerId: null,
        fabricAuditId: null, resultImages: [image] }] }], streaming: false,
      loadToolResultImage: load, onSpeak: () => {}, onStopSpeaking: () => {} };
    const initial = render(<ConversationPanel {...props} />);
    expect(load).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "View captured image" }));
    expect((await screen.findByAltText("Avatar result 1")).getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(load).toHaveBeenCalledWith(image);
    initial.unmount();
    render(<ConversationPanel {...props} />);
    expect(load).toHaveBeenCalledTimes(1);
    fireEvent.click(await screen.findByRole("button", { name: "View captured image" }));
    await screen.findByAltText("Avatar result 1");
    expect(load).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Captured")).toBeTruthy();
    expect(document.querySelector("[data-floating-agent-screen]")).toBeNull();
  });

  it("renders a real transient frame without demo recording controls", () => {
    const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
    render(
      <ConversationPanel
        messages={[]}
        streaming
        screenFrame={{
          captureId: "computer_use_0123456789abcdef0123456789abcdef.png",
          dataUrl,
        }}
        onSpeak={() => {}}
        onStopSpeaking={() => {}}
      />,
    );
    expect(screen.queryByText("Hermes's screen")).toBeNull();
    expect(document.querySelector("[data-floating-agent-screen] img")?.getAttribute("src")).toBe(dataUrl);
    expect(screen.queryByRole("button", { name: "Teach a task" })).toBeNull();
    expect(document.querySelector("[data-floating-agent-screen] .agent-cursor")).toBeNull();
  });

  it("opens the real capture by keyboard and restores focus after closing", async () => {
    const user = userEvent.setup();
    render(
      <ConversationPanel
        messages={[]}
        streaming={false}
        screenFrame={{ captureId: "computer_use_0123456789abcdef0123456789abcdef.png", dataUrl: "data:image/png;base64,iVBORw0KGgo=" }}
        onSpeak={() => {}}
        onStopSpeaking={() => {}}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Open Hermes's screen" });
    trigger.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog", { name: "Hermes's screen" })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Collapse" }));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Hermes's screen" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it.each(["mouse", "touch"])("drags the entire preview with %s, then allows another click to expand", (pointerType) => {
    render(<section aria-label="Avatar chat"><ConversationPanel messages={[]} streaming={false} screenFrame={{ captureId: "capture", dataUrl: "data:image/png;base64,abc" }} onSpeak={() => {}} onStopSpeaking={() => {}} /></section>);
    const panel = document.querySelector<HTMLElement>("[data-floating-agent-screen]")!;
    const chat = screen.getByRole("region", { name: "Avatar chat" });
    chat.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
    fireEvent(window, new Event("resize"));
    expect(panel).toBeTruthy();
    expect(screen.queryByText("Live tools")).toBeNull();
    const handle = screen.getByRole("button", { name: "Open Hermes's screen" });
    const start = Number(panel.style.left.replace("px", ""));
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(Number(panel.style.left.replace("px", ""))).toBeLessThan(start);
    handle.setPointerCapture = vi.fn();
    const image = panel.querySelector("img")!;
    const beforeDrag = Number(panel.style.left.replace("px", ""));
    fireEvent.pointerDown(image, { pointerId: 1, pointerType, isPrimary: true, button: 0, clientX: 100, clientY: 100 });
    expect(handle.setPointerCapture).toHaveBeenCalledWith(1);
    fireEvent.pointerUp(handle, { pointerId: 2 });
    expect(panel.dataset.dragging).toBe("true");
    fireEvent.pointerMove(handle, { pointerId: 1, pointerType, isPrimary: true, button: 0, clientX: 60, clientY: 100 });
    fireEvent.pointerUp(handle, { pointerId: 1 });
    fireEvent.click(handle);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(Number(panel.style.left.replace("px", ""))).toBeLessThan(beforeDrag);
    expect(panel.dataset.dragging).toBeUndefined();
    const afterDrag = panel.style.left;
    fireEvent.pointerDown(image, { pointerId: 3, pointerType, isPrimary: true, button: 0, clientX: 60, clientY: 100 });
    fireEvent.pointerMove(handle, { pointerId: 3, pointerType, clientX: 61, clientY: 100 });
    fireEvent.pointerUp(handle, { pointerId: 3 });
    expect(panel.style.left).toBe(afterDrag);
    fireEvent.click(handle);
    expect(screen.getByRole("dialog", { name: "Hermes's screen" })).toBeTruthy();
  });
});
