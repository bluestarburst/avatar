import { ChevronLeft } from "lucide-react";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ProviderIcon } from "../components/ProviderIcon.js";
import { Badge, Button, cn } from "../design/index.js";

/*
 * The provider shelf and the page behind each tile. A tile and its page are the
 * same mounted component, so a download keeps reporting while the shelf shows.
 */
const Pages = createContext<{ open?: string; setOpen(id?: string): void; aside?: ReactNode }>({ setOpen: () => undefined });
const Caption = createContext<(text?: string) => void>(() => undefined);

export const useProviderPages = () => useContext(Pages);

export function ProviderPages({ aside, children }: {
  /** Shown beside the way back, and wherever the shelf places it: which computer this is about. */
  aside?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState<string>();
  const value = useMemo(() => ({ open, setOpen, aside }), [open, aside]);
  const root = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const last = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (open) back.current?.focus();
    else if (last.current) root.current?.querySelector<HTMLElement>(`[data-provider-card="${CSS.escape(last.current)}"]`)?.focus();
    last.current = open;
  }, [open]);
  return <Pages.Provider value={value}>
    <div ref={root} className="grid min-w-0 gap-10">
      {open ? <div className="-mx-2 -mb-4 flex min-w-0 flex-wrap items-center justify-between gap-2">
        <Button ref={back} variant="ghost-muted" size="sm" onClick={() => setOpen(undefined)}>
          <ChevronLeft aria-hidden="true" />All providers
        </Button>
        {aside}
      </div> : null}
      {children}
    </div>
  </Pages.Provider>;
}

/** The first thing on the page: what Avatar has taken care of, in one line. */
export function ProviderStatement({ title, children, lit, action }: {
  title: string;
  children?: ReactNode;
  /** An AI is running and chats can use it. */
  lit?: boolean;
  action?: ReactNode;
}) {
  const { open, aside } = useProviderPages();
  if (open) return null;
  return <section aria-label="Your AI" className="grid min-w-0 gap-6 px-1 pb-2 pt-4">
    <div className="grid min-w-0 gap-2.5" role="status">
      <h2 className="flex min-w-0 items-center gap-3.5 text-display font-medium tracking-tight text-foreground">
        {title}
        {lit ? <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-success shadow-[0_0_14px_3px_color-mix(in_srgb,var(--ds-success)_45%,transparent)]" /> : null}
      </h2>
      {children ? <div className="max-w-[28rem] text-sm leading-6 text-muted-foreground [overflow-wrap:anywhere]">{children}</div> : null}
    </div>
    {action || aside ? <div className="flex min-w-0 flex-wrap items-center gap-2">{action}{aside}</div> : null}
  </section>;
}

/** One shelf of tiles. While a provider's page is open only that page shows. */
export function ProviderGrid({ title, description, status, loading, children }: {
  title: string;
  /** One line; it gives way to the tile under the pointer. */
  description: string;
  status?: ReactNode;
  /** Number of blank tiles to hold the space while the real ones load. */
  loading?: number;
  children: ReactNode;
}) {
  const { open } = useProviderPages();
  const [caption, setCaption] = useState<string>();
  useEffect(() => setCaption(undefined), [open]);
  return <Caption.Provider value={setCaption}>
    <section aria-label={title} className={open ? "contents" : "grid min-w-0 gap-4"}>
      {open ? null : <header className="grid gap-3 px-1">
        <div className="grid min-w-0 gap-0.5">
          <h3 className="text-sm font-medium text-foreground">{title}</h3>
          <p className="text-xs text-muted-foreground">
            <span className={caption ? "sr-only" : undefined}>{description}</span>
            {caption ? <span aria-hidden="true">{caption}</span> : null}
          </p>
        </div>
        {status}
      </header>}
      <div className={open ? "contents" : "grid min-w-0 grid-cols-[repeat(auto-fill,minmax(6.5rem,1fr))] gap-2"}>
        {children}
        {open ? null : Array.from({ length: loading ?? 0 }, (_, index) => <div key={index} aria-hidden="true"
          className="aspect-square animate-pulse rounded-2xl bg-hover motion-reduce:animate-none" />)}
      </div>
    </section>
  </Caption.Provider>;
}

export type ProviderBadge = { label: string; variant: "success" | "info" | "secondary" | "warning" | "error" };

const DOTS: Partial<Record<ProviderBadge["variant"], string>> = {
  success: "bg-success", info: "bg-info animate-pulse motion-reduce:animate-none", warning: "bg-warning", error: "bg-destructive",
};

/** A tile on the shelf, or the provider's page while it is open. A tile lights up when the provider is ready to use. */
export function ProviderCard({ id, provider, kind, name, label, description, badge, isDefault, action, children }: {
  id: string;
  /** Picks the mark. */
  provider: string;
  kind: "local" | "cloud";
  name: string;
  /** A shorter name for the tile. */
  label?: string;
  /** One plain sentence; no jargon. */
  description: string;
  badge?: ProviderBadge;
  isDefault?: boolean;
  /** Shown in the page header. */
  action?: ReactNode;
  children: ReactNode;
}) {
  const { open, setOpen } = useProviderPages();
  const setCaption = useContext(Caption);
  if (open && open !== id) return null;
  if (!open) {
    const state = [badge?.label, isDefault ? "Default" : undefined].filter(Boolean);
    const caption = [description, ...state].join(" · ");
    const lit = badge?.variant === "success";
    const dot = badge && DOTS[badge.variant];
    return <button type="button" data-provider-card={id} aria-label={[name, description, ...state].join(", ")} onClick={() => setOpen(id)}
      onPointerEnter={() => setCaption(caption)} onPointerLeave={() => setCaption(undefined)}
      onFocus={() => setCaption(caption)} onBlur={() => setCaption(undefined)}
      className={cn("group relative grid aspect-square min-w-0 cursor-pointer grid-rows-[1fr_auto] overflow-hidden rounded-2xl bg-hover p-3 outline-none",
        "transition-colors duration-300 hover:bg-hover-strong focus-visible:ring-[3px] focus-visible:ring-ring/50 motion-reduce:transition-none",
        lit && isDefault && "shadow-[inset_0_0_0_1px_var(--ds-input)]")}>
      {dot ? <span aria-hidden="true" className={cn("absolute end-3 top-3 size-1.5 rounded-full", dot)} /> : null}
      <span className={cn("grid place-items-center pt-2 transition-colors duration-300 group-hover:text-foreground motion-reduce:transition-none",
        lit ? "text-foreground" : "text-faint-foreground")}>
        <ProviderIcon provider={provider} kind={kind} className="size-7" />
      </span>
      <span className={cn("truncate text-center text-xs", lit ? "text-foreground" : "text-muted-foreground")}>{label ?? name}</span>
    </button>;
  }
  return <div role="group" aria-label={`${name} settings`} className="grid min-w-0 gap-6">
    <div className="flex min-w-0 flex-wrap items-center gap-4 px-1">
      <ProviderIcon provider={provider} kind={kind} className="size-9 shrink-0 text-foreground" />
      <div className="grid min-w-0 flex-[1_1_14rem] gap-0.5">
        <h2 className="flex flex-wrap items-center gap-2 text-xl font-medium tracking-tight text-foreground">
          {name}
          {badge ? <Badge variant={badge.variant}>{badge.label}</Badge> : null}
          {isDefault ? <Badge variant="info">Default</Badge> : null}
        </h2>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      {action}
    </div>
    {children}
  </div>;
}
