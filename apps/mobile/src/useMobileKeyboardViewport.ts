import { useEffect, useRef, type RefObject } from "react";
import { emitDeviceDebugEvent } from "./deviceDebug.js";

/** Keeps a mobile screen inside the visual viewport while the native keyboard
 * opens, closes, or pans the page. Screens opt in by passing their outer shell;
 * child surfaces use --mobile-visible-height and data-keyboard-open in CSS.
 * This hook does not cause a React render during WebKit's resize animation. */
export function useMobileKeyboardViewport(
  shellRef: RefObject<HTMLElement | null>,
  { revealFocusedField = false }: { revealFocusedField?: boolean } = {},
): void {
  const fullScreenHeightRef = useRef<number | undefined>(undefined);
  const largestVisualHeightRef = useRef(0);
  const screenSizeRef = useRef("");
  const safeInsetsRef = useRef({ top: 0, bottom: 0 });

  useEffect(() => {
    const visualViewport = window.visualViewport;
    if (!visualViewport) return;
    const update = () => {
      // Keep the document at its stable full-screen size. Resizing the
      // document itself causes WKWebView to oscillate between two viewports.
      const screenSize = `${window.screen.width}:${window.screen.height}`;
      if (screenSizeRef.current !== screenSize) {
        screenSizeRef.current = screenSize;
        fullScreenHeightRef.current = undefined;
        largestVisualHeightRef.current = 0;
        const probe = document.createElement("div");
        probe.style.paddingTop = "env(safe-area-inset-top, 0px)";
        probe.style.paddingBottom = "env(safe-area-inset-bottom, 0px)";
        document.body.appendChild(probe);
        safeInsetsRef.current = {
          top: parseFloat(getComputedStyle(probe).paddingTop) || 0,
          bottom: parseFloat(getComputedStyle(probe).paddingBottom) || 0,
        };
        probe.remove();
      }
      const { top: safeTop, bottom: safeBottom } = safeInsetsRef.current;
      const fullScreenHeight = window.innerHeight + safeTop + safeBottom;
      const fillsNativeScreen = safeTop + safeBottom > 0
        && Math.abs(fullScreenHeight - window.screen.height) <= 4;
      if (fillsNativeScreen) fullScreenHeightRef.current = fullScreenHeight;
      largestVisualHeightRef.current = Math.max(largestVisualHeightRef.current, visualViewport.height);
      const baselineHeight = fullScreenHeightRef.current ?? largestVisualHeightRef.current;
      const focused = document.activeElement;
      const fieldFocused = focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement;
      const obscuredHeight = baselineHeight - visualViewport.height;
      const keyboardOpen = obscuredHeight > Math.max(180, baselineHeight * 0.2)
        // iPad/external keyboards still display an input accessory bar.
        || (fieldFocused && obscuredHeight > 32);
      // pageTop is the viewport's document coordinate. On iOS, scrollY can
      // advance while offsetTop advances too; offsetTop alone positions the
      // shell above the visible screen and leaves a gap at the keyboard.
      const pageTop = Number.isFinite(visualViewport.pageTop)
        ? visualViewport.pageTop : window.scrollY + visualViewport.offsetTop;
      const shell = shellRef.current;
      if (shell) {
        shell.dataset.keyboardOpen = String(keyboardOpen);
        // The visual viewport starts panning before it is short enough to
        // count as keyboard-open, and keeps panning after it crosses back on
        // close. Follow its position for the entire transition so the header
        // never briefly scrolls away with the document.
        const top = `${pageTop}px`;
        const height = keyboardOpen ? `${visualViewport.height}px`
          : fullScreenHeightRef.current ? `${fullScreenHeightRef.current}px` : "100dvh";
        if (shell.style.getPropertyValue("--mobile-visible-top") !== top) {
          shell.style.setProperty("--mobile-visible-top", top);
        }
        if (shell.style.getPropertyValue("--mobile-visible-height") !== height) {
          shell.style.setProperty("--mobile-visible-height", height);
        }
      }
      if (keyboardOpen && revealFocusedField && shell) {
        // WebKit pans the page before this shell shrinks. Reconcile only the
        // auth scroller so the focused field stays above the keyboard toolbar.
        const field = document.activeElement;
        const scroller = shell.querySelector<HTMLElement>(".assistant-auth-page");
        if (field instanceof HTMLInputElement && scroller?.contains(field)) {
          const fieldBounds = field.getBoundingClientRect();
          const bounds = scroller.getBoundingClientRect();
          const bottomGap = fieldBounds.bottom - (bounds.bottom - 16);
          const topGap = fieldBounds.top - (bounds.top + 16);
          if (bottomGap > 0) scroller.scrollTop += bottomGap;
          else if (topGap < 0) scroller.scrollTop += topGap;
        }
      }
      if (fullScreenHeightRef.current) {
        document.documentElement.style.setProperty("--mobile-full-height", `${fullScreenHeightRef.current}px`);
      } else {
        document.documentElement.style.removeProperty("--mobile-full-height");
      }
      emitDeviceDebugEvent("conversation-trace", {
        traceKind: "viewport-measure",
        innerHeight: String(window.innerHeight),
        visualHeight: String(Math.round(visualViewport.height)),
        visualOffsetTop: String(Math.round(visualViewport.offsetTop)),
        visualPageTop: String(Math.round(pageTop)),
        scrollY: String(Math.round(window.scrollY)),
        layoutHeight: String(document.documentElement.clientHeight),
        shellTop: String(Math.round(shell?.getBoundingClientRect().top ?? 0)),
        shellHeight: String(Math.round(shell?.getBoundingClientRect().height ?? 0)),
        screenHeight: String(window.screen.height),
      });
    };
    update();
    visualViewport.addEventListener("resize", update);
    visualViewport.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    // iOS can pan the document before visualViewport emits its own scroll
    // event. Keep the shell (and its overlay header) anchored in that frame.
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("focusin", update);
    window.addEventListener("focusout", update);
    return () => {
      visualViewport.removeEventListener("resize", update);
      visualViewport.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update);
      window.removeEventListener("focusin", update);
      window.removeEventListener("focusout", update);
      document.documentElement.style.removeProperty("--mobile-full-height");
    };
  }, [shellRef, revealFocusedField]);
}
