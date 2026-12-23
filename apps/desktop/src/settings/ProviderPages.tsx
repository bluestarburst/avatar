import { ChevronLeft } from "lucide-react";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ProviderIcon } from "../components/model-picker/ModelPicker.js";
import { Badge, Button, cn } from "../design/index.js";

/*
 * The provider grid and the page behind each card, after t3code's provider
 * settings (MIT, apps/web/src/components/settings). A card and its page are the
 * same mounted component, so a download keeps reporting while the grid shows.
 */
const Pages = createContext<{ open?: string; setOpen(id?: string): void }>({ setOpen: () => undefined });

export const useProviderPages = () => useContext(Pages);

export function ProviderPages({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState<string>();
  const value = useMemo(() => ({ open, setOpen }), [open]);
  const root = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const last = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (open) back.current?.focus();
    else if (last.current) root.current?.querySelector<HTMLElement>(`[data-provider-card="${CSS.escape(last.current)}"]`)?.focus();
    last.current = open;
  }, [open]);
  return <Pages.Provider value={value}>
    <div ref={root} className="grid min-w-0 gap-8">
      {open ? <Button ref={back} variant="ghost" size="sm" className="-mb-4 justify-self-start" onClick={() => setOpen(undefined)}>
        <ChevronLeft aria-hidden="true" />All providers
      </Button> : null}
      {children}
    </div>
  </Pages.Provider>;
}

/** One group of cards. While a provider's page is open only that page shows. */
export function ProviderGrid({ title, description, action, status, children }: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  status?: ReactNode;
  children: ReactNode;
}) {
  const { open } = useProviderPages();
  return <section aria-label={title} className={open ? "contents" : "grid min-w-0 gap-3"}>
    {open ? null : <header className="grid gap-2 px-1">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="grid min-w-0 flex-[1_1_16rem] gap-0.5">
          <h2 className="text-base font-semibold leading-6 text-foreground">{title}</h2>
          {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
        </div>
        {action}
      </div>
      {status}
    </header>}
    <div className={open ? "contents" : "grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(100%,15rem),1fr))] gap-2.5"}>{children}</div>
  </section>;
}

export type ProviderBadge = { label: string; variant: "success" | "info" | "secondary" | "warning" | "error" };

/** A card in the grid, or the provider's page while it is open. */
export function ProviderCard({ id, provider, kind, name, description, badge, isDefault, action, children }: {
  id: string;
  /** Picks the icon. */
  provider: string;
  kind: "local" | "cloud";
  name: string;
  /** One plain sentence; no jargon. */
  description: string;
  badge?: ProviderBadge;
  isDefault?: boolean;
  /** Shown in the page header. */
  action?: ReactNode;
  children: ReactNode;
}) {
  const { open, setOpen } = useProviderPages();
  if (open && open !== id) return null;
  const mark = <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-border bg-muted/50 text-foreground">
    <ProviderIcon group={{ provider, kind }} />
  </span>;
  const badges = <>
    {badge ? <Badge variant={badge.variant}>{badge.label}</Badge> : null}
    {isDefault ? <Badge variant="info">Default</Badge> : null}
  </>;
  if (!open) return <button type="button" data-provider-card={id} onClick={() => setOpen(id)} className={cn(
    "flex min-w-0 cursor-pointer items-start gap-3 rounded-xl border border-border bg-card p-3.5 text-left shadow-surface outline-none",
    "transition-colors hover:bg-muted/40 focus-visible:ring-[3px] focus-visible:ring-ring/50 motion-reduce:transition-none")}>
    {mark}
    <span className="grid min-w-0 flex-1 gap-1">
      <span className="text-sm font-medium leading-5 text-foreground [overflow-wrap:anywhere]">{name}</span>
      <span className="text-xs text-muted-foreground">{description}</span>
      {badge || isDefault ? <span className="mt-1 flex flex-wrap gap-1.5">{badges}</span> : null}
    </span>
  </button>;
  return <div role="group" aria-label={`${name} settings`} className="grid min-w-0 gap-4">
    <div className="flex min-w-0 flex-wrap items-center gap-3">
      {mark}
      <div className="grid min-w-0 flex-[1_1_14rem] gap-0.5">
        <h2 className="flex flex-wrap items-center gap-2 text-base font-semibold leading-6 text-foreground">{name}{badges}</h2>
        <p className="text-xs text-muted-foreground">{description}</p>
      </div>
      {action}
    </div>
    {children}
  </div>;
}
