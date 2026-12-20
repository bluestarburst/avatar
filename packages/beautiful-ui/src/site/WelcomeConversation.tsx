import { motion, useReducedMotion } from "framer-motion";
import { FileText, Lightbulb, ListTodo, MessageSquareText, RotateCw, Sparkles, WandSparkles } from "lucide-react";
import { useState, type ReactNode } from "react";

const suggestions = [
  { label: "Help me plan my day", icon: ListTodo },
  { label: "Turn an idea into a task list", icon: Lightbulb },
  { label: "Draft a clear message", icon: MessageSquareText },
  { label: "Review a plan with me", icon: FileText },
  { label: "Brainstorm a project", icon: Sparkles },
  { label: "Help me write something", icon: WandSparkles },
] as const;

const easing = [0.16, 1, 0.3, 1] as const;

/** The upstream IceCreamHarness greeting and three-row suggestion pattern,
 * connected to Assistant's real Hermes composer and conversation command. */
export function WelcomeConversation({ firstName, composer, approval, ready, onSuggestion, onOpenTimeline, timelineLabel = "Open Avatar timeline →", notice }: {
  firstName?: string;
  composer: ReactNode;
  approval: ReactNode;
  ready: boolean;
  onSuggestion(text: string): void;
  onOpenTimeline(): void;
  timelineLabel?: string;
  notice?: ReactNode;
}) {
  const [offset, setOffset] = useState(0);
  const reducedMotion = useReducedMotion();
  const shown = [0, 1, 2].map((index) => suggestions[(offset + index) % suggestions.length]);
  const reveal = (delay: number) => ({
    initial: reducedMotion ? false : { opacity: 0, y: 23, filter: "blur(17px)" },
    animate: { opacity: 1, y: 0, filter: "blur(0px)" },
    transition: { duration: reducedMotion ? 0 : 0.8, delay: reducedMotion ? 0 : delay, ease: easing },
  });

  return <div className="min-h-0 flex-1 overflow-y-auto" aria-label="Start a conversation">
    <div className="welcome-conversation-content mx-auto flex min-h-full w-full max-w-[720px] flex-col justify-center px-4 py-9 sm:px-8">
      {notice}
      <h2 className="welcome-conversation-greeting text-[26px] font-normal leading-[1.25] tracking-[-0.02em] text-ink">
        <motion.span className="home-reveal block text-ink-3" {...reveal(0.17)}>Hello{firstName ? ` ${firstName}` : ""}.</motion.span>
        <motion.span className="home-reveal block" {...reveal(0.33)}>What can I help you with?</motion.span>
      </h2>

      <motion.div className="home-reveal relative mt-7" {...reveal(0.4)}>
        {approval}
        {composer}
      </motion.div>

      <motion.div className="welcome-conversation-suggestions home-reveal mt-6 flex flex-col" {...reveal(0.55)}>
        {shown.map(({ label, icon: Icon }) => <button
          key={label}
          type="button"
          disabled={!ready}
          onClick={() => onSuggestion(label)}
          className="-mx-2 flex min-h-11 items-center gap-3 rounded-control px-2 py-2.5 text-left text-[14px] text-ink transition-colors duration-150 hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent-ink disabled:cursor-not-allowed disabled:text-ink-2"
        >
          <Icon size={15} strokeWidth={1.9} className="shrink-0 text-ink-3" aria-hidden="true" />
          <span>{label}</span>
        </button>)}
        <div className="mt-1 flex flex-wrap items-center gap-x-5 gap-y-1 text-[12px] text-ink-2">
          <button type="button" onClick={onOpenTimeline} className="min-h-11 rounded-control px-1 py-1 transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-accent-ink">{timelineLabel}</button>
          <button type="button" onClick={() => setOffset((current) => (current + 3) % suggestions.length)} className="flex min-h-11 items-center gap-2 rounded-control px-1 py-1 transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-accent-ink">
            <RotateCw size={13} aria-hidden="true" />Shuffle suggestions
          </button>
        </div>
      </motion.div>
    </div>
  </div>;
}
