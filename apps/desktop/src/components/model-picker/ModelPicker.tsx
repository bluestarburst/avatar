import { Toolbar } from "@base-ui/react/toolbar";
import { Check, ChevronsUpDown, Cloud, Cpu, HardDrive, LayoutGrid } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  modelPickerKey,
  type ModelPickerCandidate,
  type ModelPickerList,
  type ModelPickerProviderGroup,
} from "@assistant/core/harness-fleet";
import { controlSurface, Popover, PopoverPopup, PopoverTrigger, Tooltip, cn } from "../../design/index.js";

/*
 * Model picker after t3code's ModelPickerContent and ModelPickerSidebar (MIT,
 * apps/web/src/components/chat): a 44px provider rail with a sliding selection
 * indicator on the left, and the selected provider's models with search on the
 * right. Only runnable models are listed; the footer says what was left out.
 */

const ALL = "all";
const MONOGRAMS: Record<string, string> = {
  anthropic: "A", "openai-api": "O", "openai-codex": "O", openrouter: "OR", "assistant-gemini": "G", nous: "N", xai: "X", deepseek: "DS",
  nvidia: "NV", "assistant-cloudflare": "CF",
};

export function ProviderIcon({ group }: { group: Pick<ModelPickerProviderGroup, "provider" | "kind"> }) {
  if (group.provider === "ollama") return <HardDrive className="size-4.5" aria-hidden="true" />;
  if (group.kind === "local") return <Cpu className="size-4.5" aria-hidden="true" />;
  const monogram = MONOGRAMS[group.provider.toLowerCase()];
  if (!monogram) return <Cloud className="size-4.5" aria-hidden="true" />;
  return <span aria-hidden="true" className="text-[0.6875rem] font-semibold leading-none tracking-tight">{monogram}</span>;
}

export interface ModelPickerContentProps {
  list: ModelPickerList;
  selectedKey?: string;
  busyKey?: string;
  disabled?: boolean;
  onSelect(candidate: ModelPickerCandidate): void;
  /** Rows shown above the models in the All view, such as "Auto". */
  leading?: ReactNode;
  showOtherLocal: boolean;
  onShowOtherLocalChange(next: boolean): void;
  emptyText?: string;
  className?: string;
}

export function ModelPickerContent(props: ModelPickerContentProps) {
  const { list } = props;
  const initialProvider = list.groups.find((group) => group.models.some((model) => modelPickerKey(model.reference) === props.selectedKey))?.connectionId;
  const [provider, setProvider] = useState<string>(list.groups.length > 1 ? ALL : initialProvider ?? ALL);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const [indicatorTop, setIndicatorTop] = useState<number | null>(null);
  const activeProvider = provider !== ALL && list.groups.some((group) => group.connectionId === provider) ? provider : ALL;
  const filter = query.trim().toLowerCase();
  const showRail = list.groups.length > 1;

  // Reads the selected rail item's offset to place the indicator, as t3code does.
  useLayoutEffect(() => {
    const item = railRef.current?.querySelector<HTMLElement>(`[data-model-picker-provider="${CSS.escape(activeProvider)}"]`);
    setIndicatorTop(item ? item.offsetTop + item.offsetHeight / 2 - 10 : null);
  }, [activeProvider, list.groups]);

  const visibleGroups = useMemo(() => {
    const scoped = filter || activeProvider === ALL ? list.groups : list.groups.filter((group) => group.connectionId === activeProvider);
    return scoped
      .map((group) => ({
        ...group,
        models: filter
          ? group.models.filter((model) => model.label.toLowerCase().includes(filter) || model.reference.model.toLowerCase().includes(filter))
          : group.models,
      }))
      .filter((group) => group.models.length > 0);
  }, [activeProvider, filter, list.groups]);
  const showHeadings = Boolean(filter) || activeProvider === ALL;

  const railButton = (id: string, label: string, icon: ReactNode) => (
    <div key={id} className="relative w-full" data-model-picker-provider={id}>
      <Tooltip label={label} side="left">
        <Toolbar.Button type="button" aria-label={label} aria-pressed={activeProvider === id}
          className={cn("relative flex aspect-square w-full cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:bg-hover focus-visible:outline-none",
            activeProvider === id && "text-foreground")}
          onClick={() => { setProvider(id); setQuery(""); }}>
          {icon}
        </Toolbar.Button>
      </Tooltip>
    </div>
  );

  const hidden = list.hiddenUnavailable + list.hiddenOtherLocal;
  return (
    <div className={cn("relative flex h-72 max-h-[min(18rem,60vh)] w-full flex-row overflow-hidden", props.className)} data-model-picker-content="true">
      {showRail ? (
        <Toolbar.Root orientation="vertical" aria-label="Providers" className="w-11 shrink-0 overflow-hidden bg-hover/40"
          onKeyDown={(event) => {
            if (event.key === "ArrowRight" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
              event.preventDefault();
              searchRef.current?.focus();
            }
          }}>
          <div className="h-full overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <div ref={railRef} className="relative flex min-h-full flex-col gap-1 p-1">
              {indicatorTop !== null ? (
                <div aria-hidden="true" className="pointer-events-none absolute right-1 z-10 h-5 w-0.75 rounded-full bg-primary transition-[top] duration-200 ease-out" style={{ top: indicatorTop }} />
              ) : null}
              {railButton(ALL, "All models", <LayoutGrid className="size-4.5" aria-hidden="true" />)}
              <div className="border-b border-border/70" aria-hidden="true" />
              {list.groups.map((group) => railButton(group.connectionId, group.name, <ProviderIcon group={group} />))}
            </div>
          </div>
        </Toolbar.Root>
      ) : null}
      <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", showRail && "border-l border-border/70")}>
        <div className="shrink-0 p-1.5">
          <input ref={searchRef} type="search" aria-label="Search models" placeholder="Search models…" value={query}
            onChange={(event) => setQuery(event.target.value)}
            className={cn(controlSurface, "h-7 w-full px-2 text-xs [&::-webkit-search-cancel-button]:appearance-none")} />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1 pb-1" role="listbox" aria-label="Models">
          {showHeadings && !filter ? props.leading : null}
          {visibleGroups.length === 0 ? (
            <p className="px-2 py-3 text-xs text-muted-foreground">{filter ? "No models match." : props.emptyText ?? "No models are ready on this computer."}</p>
          ) : visibleGroups.map((group) => (
            <div key={group.connectionId} role="group" aria-label={group.name}>
              {showHeadings ? <p className="px-2 pt-2 pb-0.5 text-2xs font-medium text-faint-foreground">{group.name}</p> : null}
              {group.models.map((model) => {
                const key = modelPickerKey(model.reference);
                const selected = key === props.selectedKey;
                return (
                  <button key={key} type="button" role="option" aria-selected={selected} disabled={props.disabled || Boolean(props.busyKey)}
                    data-selected={selected || undefined}
                    className="flex min-h-8 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-foreground outline-none transition-colors hover:bg-hover focus-visible:bg-hover data-[selected]:font-medium disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent"
                    onClick={() => props.onSelect(model)}>
                    <span className="min-w-0 flex-1 truncate">{model.label}</span>
                    <span className="max-w-32 shrink-0 truncate text-xs font-normal text-muted-foreground">
                      {props.busyKey === key ? "Preparing…" : model.detail ?? (model.kind === "local" ? "On device" : "Cloud")}
                    </span>
                    <Check className={cn("size-3.5 shrink-0", !selected && "invisible")} aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          ))}
        </div>
        {hidden > 0 || props.showOtherLocal ? (
          <div className="flex shrink-0 items-center gap-2 border-t border-border/70 px-2.5 py-1.5 text-xs text-muted-foreground">
            <span className="min-w-0 flex-1 truncate">
              {list.hiddenUnavailable > 0 ? `${list.hiddenUnavailable} not ready hidden` : null}
            </span>
            {list.hiddenOtherLocal > 0 || props.showOtherLocal ? (
              <button type="button" className="shrink-0 underline-offset-2 hover:text-foreground hover:underline"
                onClick={() => props.onShowOtherLocalChange(!props.showOtherLocal)}>
                {props.showOtherLocal ? "Hide other local models" : `Show ${list.hiddenOtherLocal} other local`}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** Settings trigger + popover around ModelPickerContent, replacing a long native select. */
export function ModelPickerPopover(props: Omit<ModelPickerContentProps, "onSelect"> & {
  label: string;
  triggerLabel: string;
  onOpen?(): void;
  onSelect(candidate: ModelPickerCandidate): void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={(next) => {
      setOpen(next);
      if (next) props.onOpen?.();
    }}>
      <PopoverTrigger disabled={props.disabled} aria-label={props.label}
        className={cn(controlSurface, "inline-flex h-8 w-full min-w-0 cursor-pointer items-center justify-between gap-2 px-2.5 text-left text-sm focus-visible:ring-[3px] data-[popup-open]:border-ring disabled:cursor-not-allowed disabled:opacity-60")}>
        <span className="min-w-0 truncate">{props.triggerLabel}</span>
        <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverPopup align="start" padding="none" className="w-[min(24rem,calc(100vw-2rem))] overflow-hidden p-0">
        <ModelPickerContent {...props} onSelect={(candidate) => { props.onSelect(candidate); setOpen(false); }} />
      </PopoverPopup>
    </Popover>
  );
}
