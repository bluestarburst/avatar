import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, type LucideIcon } from "lucide-react";
import { SettingsHeading } from "@assistant/ui";
import { Button } from "./button.js";
import { cn } from "./utils.js";

export type SettingsDestination = {
  id: string;
  title: string;
  group: string;
  icon: LucideIcon;
  content: ReactNode;
};

/*
 * Desktop settings frame after t3code's settings sidebar and page container
 * (MIT, apps/web/src/components/settings). A navigation column of 40px pills
 * beside one rounded page with a title and a readable stack of sections.
 */
export function SettingsLayout({ sections, onClose, initialSection }: {
  sections: readonly SettingsDestination[];
  onClose(): void;
  initialSection?: string;
}) {
  const [activeId, setActiveId] = useState(initialSection ?? sections[0]?.id);
  const selected = sections.find(section => section.id === activeId) ?? sections[0];
  const panelId = useId();
  const content = useRef<HTMLDivElement>(null);
  const positions = useRef(new Map<string, number>());
  const focusPanel = useRef(Boolean(initialSection));
  useLayoutEffect(() => {
    if (!content.current) return;
    content.current.scrollTop = positions.current.get(selected?.id ?? "") ?? 0;
    if (focusPanel.current) content.current.focus({ preventScroll: true });
  }, [selected?.id]);
  return <div className="grid h-full min-h-0 grid-cols-[224px_minmax(0,1fr)] overflow-hidden bg-sidebar text-foreground">
    <aside className="flex min-h-0 flex-col pt-[max(12px,var(--assistant-window-controls-clearance,0px))]">
      <div className="px-3 pb-3">
        <Button variant="ghost-muted" className="px-3" onClick={onClose}>
          <ArrowLeft aria-hidden="true" />Back to chat
        </Button>
      </div>
      <nav aria-label="Settings sections" className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">
        {[...new Set(sections.map(section => section.group))].map(group => {
          const rows = sections.filter(section => section.group === group);
          return <section key={group} aria-label={group} className="mt-4 first:mt-0">
            <div className="grid gap-0.5">{rows.map(({ id, title, icon: Icon }) => <button key={id} type="button" aria-controls={panelId}
              aria-current={selected?.id === id ? "page" : undefined}
              className={cn("flex h-10 w-full min-w-0 cursor-pointer items-center gap-3 rounded-full px-3.5 text-left text-sm text-muted-foreground outline-none transition-colors hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                selected?.id === id && "bg-hover-strong font-medium text-foreground hover:bg-hover-strong")}
              onClick={() => {
                if (selected && content.current) positions.current.set(selected.id, content.current.scrollTop);
                focusPanel.current = true;
                setActiveId(id);
              }}>
              <Icon className="size-4.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              <span className="min-w-0 truncate">{title}</span>
            </button>)}</div>
          </section>;
        })}
      </nav>
    </aside>
    <div ref={content} id={panelId} tabIndex={-1} aria-label={selected?.title} className="my-2 me-2 min-h-0 min-w-0 overflow-y-auto rounded-xl bg-background outline-none [scrollbar-gutter:stable] [overflow-wrap:anywhere]">
      <div key={selected?.id} className="mx-auto grid w-full max-w-2xl min-w-0 gap-8 px-8 pt-[max(32px,calc(var(--assistant-window-controls-clearance,0px)+4px))] pb-16">
        {selected ? <SettingsHeading level="page">{selected.title}</SettingsHeading> : null}
        {selected?.content}
      </div>
    </div>
  </div>;
}
