import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

export type ChatTab = { id: string; title: string };

/** Production chat shell. Content and actions come from Assistant's Hermes projection. */
export function ChatTabs({ tabs, activeTabId, onSelectTab, onCloseTab, onNewTab }: {
  tabs: readonly ChatTab[];
  activeTabId?: string;
  onSelectTab(id: string): void;
  onCloseTab(id: string): void;
  onNewTab(): void;
}) {
  const reducedMotion = useReducedMotion();
  return <div className="flex h-9 min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" role="tablist" aria-label="Open chats">
    <AnimatePresence initial={false}>
      {tabs.map((tab) => (
        <motion.div
          key={tab.id}
          layout={!reducedMotion}
          initial={reducedMotion ? false : { opacity: 0, width: 0, scale: 0.94 }}
          animate={{ opacity: 1, width: 144, scale: 1 }}
          exit={reducedMotion ? undefined : { opacity: 0, width: 0, scale: 0.94 }}
          transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
          className={`group/tab relative flex h-7 shrink-0 items-center gap-0.5 overflow-hidden rounded-[7px] pl-2.5 pr-0.5 text-[12.5px] font-medium transition-colors duration-100 ${tab.id === activeTabId ? "text-ink" : "text-ink-2 hover:bg-hover hover:text-ink"}`}
        >
          {tab.id === activeTabId ? <motion.span layoutId="active-chat-tab" transition={{ type: "spring", bounce: 0.18, duration: 0.35 }} className="absolute inset-0 rounded-[7px] bg-hover-2" /> : null}
          <button type="button" role="tab" aria-selected={tab.id === activeTabId} onClick={() => onSelectTab(tab.id)} title={tab.title} className="relative z-10 min-w-0 flex-1 text-left"><span className="block truncate">{tab.title}</span></button>
          <button type="button" aria-label={`Close ${tab.title} tab`} onClick={() => onCloseTab(tab.id)} className="relative z-10 -my-1 flex size-6 shrink-0 items-center justify-center rounded-[5px] text-ink-3 transition-[background-color,color] duration-100 hover:bg-hover-2 hover:text-ink">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12" /></svg>
          </button>
        </motion.div>
      ))}
    </AnimatePresence>
    <button type="button" aria-label="New chat tab" onClick={onNewTab} className="ml-0.5 flex size-7 shrink-0 items-center justify-center rounded-[7px] text-ink-3 transition-colors duration-100 hover:bg-hover hover:text-ink">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
    </button>
  </div>;
}

export default function IceCreamHarness({ children, approval, composer, welcome = false }: {
  children: ReactNode;
  approval?: ReactNode;
  composer?: ReactNode;
  welcome?: boolean;
}) {
  const footerRef = useRef<HTMLDivElement>(null);
  const previousWelcomeRef = useRef(welcome);
  const [footerHeight, setFooterHeight] = useState(112);
  useLayoutEffect(() => {
    const footer = footerRef.current;
    if (!footer) return;
    const measure = () => setFooterHeight(footer.offsetHeight);
    measure();
    const observer = new ResizeObserver(measure);
    // Border box: the keyboard changes only the footer's padding, which a content-box observer never sees.
    observer.observe(footer, { box: "border-box" });
    return () => observer.disconnect();
  }, [welcome]);
  useLayoutEffect(() => {
    if (previousWelcomeRef.current && !welcome) {
      footerRef.current?.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message to Avatar"]')?.focus();
    }
    previousWelcomeRef.current = welcome;
  }, [welcome]);
  return (
    <section className="relative flex min-h-0 flex-1 flex-col bg-page text-ink" aria-label="Avatar chat" style={{ "--assistant-composer-height": `${welcome ? 0 : footerHeight}px` } as CSSProperties}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</div>
      {!welcome ? <div ref={footerRef} className="assistant-chat-footer pointer-events-none absolute inset-x-0 bottom-0 z-10 bg-transparent px-3 pb-3 pt-7 sm:px-6 sm:pb-5">
        {/* A layout beside the chat (the desktop model panel) may narrow and shift the column. */}
        <div className="pointer-events-auto mx-auto max-w-[var(--assistant-chat-width,720px)] translate-x-[var(--assistant-chat-offset,0px)] transition-[translate,max-width] duration-300 ease-out motion-reduce:transition-none">
          {approval}
          {composer}
        </div>
      </div> : null}
    </section>
  );
}
