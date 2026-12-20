import { useEffect, useState, type RefObject } from "react";
import type { LiveSelectionAction, LiveSelection } from "../primitives/SelectionActions.js";

const MAX_SELECTION_LENGTH = 4_000;

/** One selection observer per transcript, shared by desktop and mobile. */
export function useTranscriptSelection(
  rootRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  transcriptMode: "regular" | "virtualized",
  contentKey: string,
): { selection: LiveSelection | null; dismiss(): void } {
  const [selection, setSelection] = useState<LiveSelection | null>(null);

  useEffect(() => {
    setSelection(null);
    if (!enabled) {
      return;
    }
    const root = rootRef.current;
    if (!root) return;
    let clearTimer: number | undefined;
    let touchTimer: number | undefined;
    function dismiss() {
      window.clearTimeout(clearTimer);
      setSelection(null);
    }
    function scheduleDismiss() {
      window.clearTimeout(clearTimer);
      // A toolbar click can collapse the native selection before click fires.
      clearTimer = window.setTimeout(() => {
        if (document.activeElement?.closest("[data-live-selection-actions]")) return;
        setSelection(null);
      }, 120);
    }
    function update() {
      const native = window.getSelection();
      const text = native?.toString().trim() ?? "";
      if (!native || native.rangeCount === 0 || !text || text.length > MAX_SELECTION_LENGTH) {
        scheduleDismiss();
        return;
      }
      const anchorArticle = assistantArticle(native.anchorNode);
      const focusArticle = assistantArticle(native.focusNode);
      if (!anchorArticle || anchorArticle !== focusArticle || !root?.contains(anchorArticle)) {
        scheduleDismiss();
        return;
      }
      const range = native.getRangeAt(0);
      const bounds = range.getBoundingClientRect?.();
      if (!bounds) {
        scheduleDismiss();
        return;
      }
      window.clearTimeout(clearTimer);
      const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
      const y = bounds.bottom + 58 < viewportHeight
        ? bounds.bottom + 8
        : Math.max(8, bounds.top - 52);
      setSelection((current) => current?.text === text && current.y === y ? current : { text, y });
    }
    function updateAfterTouch() {
      window.clearTimeout(touchTimer);
      touchTimer = window.setTimeout(update, 0);
    }
    root.addEventListener("mouseup", update);
    root.addEventListener("touchend", updateAfterTouch, { passive: true });
    root.addEventListener("scroll", dismiss, true);
    document.addEventListener("selectionchange", update);
    window.addEventListener("resize", dismiss);
    window.visualViewport?.addEventListener("resize", dismiss);
    return () => {
      window.clearTimeout(clearTimer);
      window.clearTimeout(touchTimer);
      root.removeEventListener("mouseup", update);
      root.removeEventListener("touchend", updateAfterTouch);
      root.removeEventListener("scroll", dismiss, true);
      document.removeEventListener("selectionchange", update);
      window.removeEventListener("resize", dismiss);
      window.visualViewport?.removeEventListener("resize", dismiss);
    };
  }, [enabled, rootRef, transcriptMode, contentKey]);

  return { selection, dismiss: () => setSelection(null) };
}

function assistantArticle(node: Node | null): HTMLElement | null {
  const element = node instanceof Element ? node : node?.parentElement;
  const article = element?.closest<HTMLElement>('.beautiful-message[aria-label="assistant message"]');
  return article ?? null;
}

export function selectionActionDraft(action: LiveSelectionAction | string, selectedText: string): string {
  const instruction = action === "Explain" ? "Explain this selected passage in plain language."
    : action === "Improve" ? "Improve this selected passage while preserving its meaning."
      : action === "Shorten" ? "Shorten this selected passage while keeping its key details."
        : action === "Fix grammar" ? "Fix the grammar in this selected passage without changing its meaning."
          : action.trim();
  const quote = selectedText.trim().split(/\r?\n/).map((line) => `> ${line}`).join("\n");
  return `${instruction}\n\nSelected passage:\n${quote}`;
}
