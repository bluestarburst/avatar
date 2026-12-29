import { motion, useReducedMotion } from "framer-motion";
import type { ReactNode } from "react";

const suggestions = ["Plan my day", "Help me write something", "Brainstorm ideas"] as const;

const easing = [0.16, 1, 0.3, 1] as const;

/** The empty chat: Avatar's face, one question, the real composer and three
 * suggestions that send as soon as they are pressed. */
export function WelcomeConversation({ firstName, composer, approval, ready, onSuggestion, notice }: {
  firstName?: string;
  composer: ReactNode;
  approval: ReactNode;
  ready: boolean;
  onSuggestion(text: string): void;
  notice?: ReactNode;
}) {
  const reducedMotion = useReducedMotion();
  const reveal = (delay: number) => ({
    initial: reducedMotion ? false : { opacity: 0, y: 12 },
    animate: { opacity: 1, y: 0 },
    transition: { duration: reducedMotion ? 0 : 0.5, delay: reducedMotion ? 0 : delay, ease: easing },
  });

  return <div className="min-h-0 flex-1 overflow-y-auto" aria-label="Start a conversation">
    <div className="welcome-conversation-content mx-auto flex min-h-full w-full max-w-[680px] flex-col justify-center px-4 py-9 sm:px-8">
      {notice}
      <motion.div className="welcome-conversation-greeting flex flex-col items-center text-center" {...reveal(0.05)}>
        <img src="/apple-touch-icon.png" alt="" className="welcome-conversation-icon size-20 rounded-[22px]" />
        <h2 className="mt-5 text-[28px] font-semibold leading-tight tracking-[-0.02em] text-ink">Hi{firstName ? ` ${firstName}` : ""}! What’s up?</h2>
      </motion.div>

      <motion.div className="relative mt-7" {...reveal(0.12)}>
        {approval}
        {composer}
      </motion.div>

      <motion.div className="welcome-conversation-suggestions mt-5 flex flex-wrap justify-center gap-2" {...reveal(0.2)}>
        {suggestions.map((label) => <button
          key={label}
          type="button"
          disabled={!ready}
          onClick={() => onSuggestion(label)}
          className="min-h-11 rounded-full bg-field px-5 text-[14px] font-medium text-ink transition-colors duration-150 hover:bg-hover-2 focus-visible:outline-2 focus-visible:outline-accent-ink disabled:cursor-not-allowed disabled:opacity-50"
        >{label}</button>)}
      </motion.div>
    </div>
  </div>;
}
