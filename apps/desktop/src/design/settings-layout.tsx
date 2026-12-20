import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, Search, type LucideIcon } from "lucide-react";
import { Button } from "./button.js";
import { cn } from "./utils.js";

export type SettingsDestination = {
  id: string;
  title: string;
  description: string;
  group: string;
  icon: LucideIcon;
  content: ReactNode;
};

/*
 * Desktop settings frame after t3code's settings sidebar and page container
 * (MIT, apps/web/src/components/settings). A 232px navigation column with a
 * filter field and grouped 32px rows; the page column holds a title and a
 * readable stack of sections.
 */
export function SettingsLayout({ sections, onClose, initialSection }: {
  sections: readonly SettingsDestination[];
  onClose(): void;
  initialSection?: string;
}) {
  const [activeId, setActiveId] = useState(initialSection ?? sections[0]?.id);
  const [query, setQuery] = useState("");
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
  const needle = query.trim().toLocaleLowerCase();
  const matches = sections.filter(section => `${section.title} ${section.description} ${section.group}`.toLocaleLowerCase().includes(needle));
  return <div className="grid h-full min-h-0 grid-cols-[232px_minmax(0,1fr)] overflow-hidden bg-background text-foreground">
    <aside className="flex min-h-0 flex-col border-r border-border bg-sidebar pt-[max(12px,var(--assistant-window-controls-clearance,0px))]">
      <div className="grid gap-2 px-3 pb-2">
        <Button variant="ghost-muted" size="sm" className="justify-start px-2" onClick={onClose}>
          <ArrowLeft aria-hidden="true" />Back to chat
        </Button>
        <div className="relative">
          <Search aria-hidden="true" className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <input type="search" aria-label="Search settings" placeholder="Search" value={query} onChange={event => setQuery(event.target.value)}
            className="h-8 w-full rounded-lg border border-input bg-card ps-8 pe-2.5 text-sm outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/20 dark:bg-field [&::-webkit-search-cancel-button]:appearance-none" />
        </div>
      </div>
      <nav aria-label="Settings sections" className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">
        {[...new Set(sections.map(section => section.group))].map(group => {
          const rows = matches.filter(section => section.group === group);
          return rows.length ? <section key={group} aria-label={group} className="mt-3 first:mt-1">
            <h2 className="px-2 pb-1 text-xs font-medium leading-5 text-muted-foreground">{group}</h2>
            <div className="grid gap-px">{rows.map(({ id, title, description, icon: Icon }) => <button key={id} type="button" aria-controls={panelId}
              aria-current={selected?.id === id ? "page" : undefined}
              className={cn("flex h-8 w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2 text-left text-sm text-foreground outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                selected?.id === id && "bg-hover-strong font-medium hover:bg-hover-strong")}
              onClick={() => {
                if (selected && content.current) positions.current.set(selected.id, content.current.scrollTop);
                focusPanel.current = true;
                setActiveId(id);
              }}>
              <Icon className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
              <span className="min-w-0 truncate">{title}</span>
              <span className="sr-only"> {description}</span>
            </button>)}</div>
          </section> : null;
        })}
        {!matches.length ? <p role="status" className="px-2 py-6 text-sm text-muted-foreground">No settings found.</p> : null}
      </nav>
    </aside>
    <div ref={content} id={panelId} tabIndex={-1} aria-label={selected?.title} className="min-h-0 min-w-0 overflow-y-auto outline-none [overflow-wrap:anywhere]">
      <div key={selected?.id} className="mx-auto grid w-full max-w-2xl min-w-0 gap-8 px-8 pt-[max(40px,calc(var(--assistant-window-controls-clearance,0px)+16px))] pb-16">
        {selected ? <header className="grid gap-1 px-1">
          <h1 className="text-xl font-semibold leading-7 text-foreground">{selected.title}</h1>
          <p className="text-sm text-muted-foreground">{selected.description}</p>
        </header> : null}
        {selected?.content}
      </div>
    </div>
  </div>;
}
