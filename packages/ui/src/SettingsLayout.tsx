import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, Search, X, type LucideIcon } from "lucide-react";
import { Button, Input } from "./components.js";

export type SettingsDestination = {
  id: string;
  title: string;
  description: string;
  group: string;
  icon: LucideIcon;
  content: ReactNode;
};

/** Grouped section sidebar that drills in on narrow windows; styled by settings-layout.css. */
export function SettingsLayout({ sections, onClose, initialSection }: {
  sections: readonly SettingsDestination[];
  onClose(): void;
  initialSection?: string;
}) {
  const [activeId, setActiveId] = useState<string | undefined>(initialSection);
  const [query, setQuery] = useState("");
  const selected = sections.find(section => section.id === activeId) ?? sections[0];
  const panelId = useId();
  const content = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLElement>(null);
  const lastRow = useRef<HTMLButtonElement>(null);
  const positions = useRef(new Map<string, number>());
  const menuPosition = useRef(0);
  const savePosition = () => {
    if (selected && content.current?.getClientRects().length) positions.current.set(selected.id, content.current.scrollTop);
  };
  useLayoutEffect(() => {
    if (content.current) content.current.scrollTop = positions.current.get(selected?.id ?? "") ?? 0;
    if (activeId) content.current?.focus({ preventScroll: true });
    else {
      if (menu.current) menu.current.scrollTop = menuPosition.current;
      lastRow.current?.focus({ preventScroll: true });
    }
  }, [selected?.id, activeId]);
  const matches = sections.filter(section => `${section.title} ${section.description} ${section.group}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  return <div className="assistant-settings-layout" data-section-open={Boolean(activeId)}>
    <header className="assistant-settings-mobile-header">
      <Button variant="ghost" size="icon" aria-label={activeId ? "Back to settings" : "Back to chat"} onClick={() => {
        if (!activeId) return onClose();
        savePosition(); setActiveId(undefined);
      }}><ChevronLeft aria-hidden="true" className="size-4" /></Button>
      <h1>{activeId ? selected?.title : "Settings"}</h1>
    </header>
    <aside ref={menu} className="assistant-settings-menu">
      <header className="assistant-settings-desktop-header"><h1>Settings</h1><Button variant="ghost" size="icon" aria-label="Back to chat" onClick={onClose}><X className="size-4" aria-hidden="true" /></Button></header>
      <div className="assistant-settings-search"><Search className="size-4 shrink-0" aria-hidden="true" /><Input type="search" aria-label="Search settings" placeholder="Search settings" value={query} onChange={event => setQuery(event.target.value)} /></div>
      <nav aria-label="Settings sections">
        {[...new Set(sections.map(section => section.group))].map(group => {
          const rows = matches.filter(section => section.group === group);
          return rows.length ? <section key={group} className="assistant-settings-group" aria-label={group}>
            <h2>{group}</h2>
            <div className="assistant-settings-rows">{rows.map(({ id, title, description, icon: Icon }) => <Button key={id} variant="ghost" className="assistant-settings-row" aria-controls={panelId} aria-current={selected?.id === id ? "page" : undefined} onClick={event => {
              savePosition(); menuPosition.current = menu.current?.scrollTop ?? 0;
              lastRow.current = event.currentTarget; setActiveId(id);
            }}>
              <Icon className="size-4 shrink-0" aria-hidden="true" />
              <span className="assistant-settings-row-label"><span>{title}</span><span>{description}</span></span>
              <ChevronRight className="assistant-settings-chevron size-4 shrink-0" aria-hidden="true" />
            </Button>)}</div>
          </section> : null;
        })}
        {!matches.length ? <p role="status" className="assistant-settings-empty">No settings found.</p> : null}
      </nav>
    </aside>
    <div ref={content} id={panelId} tabIndex={-1} onScroll={savePosition} className="assistant-settings-content" aria-label={selected?.title}>
      <div key={selected?.id} className="assistant-settings-panel">{selected?.content}</div>
    </div>
  </div>;
}
