import { useLayoutEffect, useRef, useState } from "react";

/*
 * Long-message fold adapted from T3 Code's CollapsibleUserMessageBody
 * (MIT, Copyright (c) 2026 T3 Tools Inc.,
 * https://github.com/pingdotgg/t3code/blob/main/apps/mobile/src/features/threads/CollapsibleUserMessageBody.tsx).
 * See docs/ui-component-provenance.md.
 */

const FOLDED_HEIGHT = 176;

/** Fold only when opening at least doubles what is on screen. */
const tallEnoughToFold = (height: number) => height >= FOLDED_HEIGHT * 2;

/** A user's own text, verbatim with its line breaks, folded behind "Show full message" when it is very long. */
export function CollapsibleUserText({ text }: { text: string }) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [tall, setTall] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    // The fold clips the outer box, so the content keeps its full height while folded.
    const measure = () => setTall(tallEnoughToFold(content.scrollHeight));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, []);
  const folded = tall && !expanded;
  return <div className="user-text">
    <div className={folded ? "user-text-folded" : undefined} style={folded ? { maxHeight: FOLDED_HEIGHT } : undefined}>
      <div ref={contentRef} className="whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</div>
    </div>
    {tall ? <button type="button" className="user-text-toggle" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      {expanded ? "Show less" : "Show full message"}
    </button> : null}
  </div>;
}
