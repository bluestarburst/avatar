import { AnimatePresence, motion, useReducedMotion, type Transition } from "framer-motion";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { isTauriEnvironment } from "../tauriBridge.js";

// Slightly bouncy: the chat settles with one small overshoot, the model with a
// livelier pop. Both animate transforms and opacity only, never layout width.
const slide: Transition = { type: "spring", stiffness: 320, damping: 27, mass: 0.9 };
const pop: Transition = {
  scale: { type: "spring", stiffness: 260, damping: 15, mass: 0.8 },
  y: { type: "spring", stiffness: 260, damping: 18, mass: 0.8 },
  opacity: { duration: 0.22, ease: "easeOut" },
};
const instant: Transition = { duration: 0 };
const CHAT_MAX = 720;
// The width the standing figure and its gestures need to fill the panel's height
// (the stage camera's margins in `renderer.ts`: .72 wide by 1.14 high).
const FIGURE_ASPECT = .72 / 1.14;
const SIDE_ROOM = 48;

/**
 * Side by side the chat and the model split 2:1 and are centered as one group.
 * Once the chat has its full width, a tall window gives the model the spare room,
 * so it stands as high as the chat instead of stopping at a narrow panel.
 */
export function chatStageLayout(width: number, height: number): { chat: number; panel: number } {
  const chat = Math.min(width * 2 / 3, CHAT_MAX);
  const panel = Math.max(Math.min(width / 3, CHAT_MAX / 2), Math.min(height * FIGURE_ASPECT, width - CHAT_MAX - SIDE_ROOM));
  return { chat: Math.round(chat), panel: Math.round(panel) };
}

export function AvatarChatLayout({ children, active }: { children: ReactNode; active: boolean }) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const layout = useRef<HTMLDivElement | null>(null);
  const latest = useRef<ImageData | null>(null);
  const [shown, setShown] = useState(false);
  const [size, setSize] = useState({ chat: CHAT_MAX, panel: CHAT_MAX / 2 });
  const reduceMotion = useReducedMotion();

  const paint = useCallback((target: HTMLCanvasElement | null) => {
    const frame = latest.current;
    const context = target?.getContext("2d");
    if (!target || !frame || !context) return;
    if (target.width !== frame.width || target.height !== frame.height) {
      target.width = frame.width;
      target.height = frame.height;
    }
    context.putImageData(frame, 0, 0);
  }, []);
  // The panel mounts on its first frame; paint that frame as the canvas attaches.
  const attach = useCallback((target: HTMLCanvasElement | null) => {
    canvas.current = target;
    paint(target);
  }, [paint]);

  useEffect(() => {
    if (!active || !isTauriEnvironment() || !window.BroadcastChannel) return;
    const channel = new BroadcastChannel("avatar-chat-stage");
    let session = "";
    let lastFrame = 0;
    function release() {
      if (!session) return;
      channel.postMessage({ session, release: true });
      session = "";
      lastFrame = 0;
      setShown(false);
    }
    // WebView focus events can arrive before hasFocus() changes on restore.
    // Keep the watchdog alive even when there is no active session.
    function focus() {
      if (!document.hasFocus() || document.hidden) return release();
      if (lastFrame && performance.now() - lastFrame > 1800) release();
      session ||= crypto.randomUUID();
      const box = layout.current, ratio = window.devicePixelRatio || 1;
      const width = box ? Math.round(chatStageLayout(box.clientWidth, box.clientHeight).panel * ratio) : 0;
      const height = box ? Math.round(box.clientHeight * ratio) : 0;
      channel.postMessage(width > 0 && height > 0 ? { session, width, height } : { session });
    }
    const timer = window.setInterval(focus, 350);
    channel.onmessage = ({ data }) => {
      if (!session || data.session !== session || !(data.frame instanceof ImageData)) return;
      latest.current = data.frame;
      paint(canvas.current);
      setShown(true);
      channel.postMessage({ session, ack: true });
      lastFrame = performance.now();
    };
    window.addEventListener("focus", focus);
    window.addEventListener("blur", release);
    document.addEventListener("visibilitychange", focus);
    focus();
    return () => {
      clearInterval(timer);
      release();
      channel.close();
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", release);
      document.removeEventListener("visibilitychange", focus);
    };
  }, [active, paint]);

  // The composer lives in the harness footer, outside this layout. While the
  // model is shown it follows the chat column's width and center.
  useEffect(() => {
    const box = layout.current, harness = box?.closest<HTMLElement>("section");
    if (!box || !harness || !shown) return;
    const align = () => {
      const next = chatStageLayout(box.clientWidth, box.clientHeight);
      setSize(current => current.chat === next.chat && current.panel === next.panel ? current : next);
      harness.style.setProperty("--assistant-chat-width", `${next.chat}px`);
      harness.style.setProperty("--assistant-chat-offset", `${next.panel / 2}px`);
    };
    align();
    const observer = new ResizeObserver(align);
    observer.observe(box);
    return () => {
      observer.disconnect();
      harness.style.removeProperty("--assistant-chat-width");
      harness.style.removeProperty("--assistant-chat-offset");
    };
  }, [shown]);

  return <div ref={layout} className="relative flex min-h-0 min-w-0 flex-1 justify-center" data-avatar-panel={shown ? "shown" : "hidden"}>
    <AnimatePresence initial={false} mode="popLayout">
      {shown && <motion.aside
        key="avatar"
        aria-label="Avatar"
        className="pointer-events-none relative shrink-0"
        style={{ originY: 1, width: size.panel }}
        initial={reduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.82, y: 18 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={reduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.9, y: 10 }}
        transition={reduceMotion ? { duration: 0.15 } : pop}
      >
        <canvas ref={attach} className="absolute inset-0 size-full object-contain object-bottom" />
      </motion.aside>}
    </AnimatePresence>
    <motion.div
      layout="position"
      layoutDependency={shown}
      transition={reduceMotion ? instant : slide}
      className={`relative flex min-h-0 min-w-0 flex-col ${shown ? "shrink-0" : "flex-1"}`}
      style={shown ? { width: size.chat } : undefined}
    >{children}</motion.div>
  </div>;
}
