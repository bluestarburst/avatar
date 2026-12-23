import * as React from "react";
import { Input as HeroInput } from "@heroui/react/input";
import { Button as HeroButton } from "@heroui/react/button";
import { Chip as HeroChip } from "@heroui/react/chip";
import { Drawer } from "@heroui/react/drawer";
import { Modal as HeroModal } from "@heroui/react/modal";
import { Popover as HeroPopover } from "@heroui/react/popover";
import { Tooltip as HeroTooltip } from "@heroui/react/tooltip";
import { ListBox } from "@heroui/react/list-box";
import { TextArea as HeroTextArea } from "@heroui/react/textarea";
import { Dialog } from "@base-ui/react/dialog";
import { AlertDialog } from "@base-ui/react/alert-dialog";
import { Tabs } from "@base-ui/react/tabs";
import { Progress } from "@base-ui/react/progress";
import { MessageScroller as HeadlessMessageScroller } from "@shadcn/react/message-scroller";
import {
  Virtuoso,
  type Components as VirtuosoComponents,
  type VirtuosoHandle,
} from "react-virtuoso";
import {
  ArrowDown,
  Ban,
  Check,
  CheckCheck,
  CircleAlert,
  Clock3,
  Inbox,
  LoaderCircle,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  Send,
  WifiOff,
} from "lucide-react";
import { Toaster } from "sonner";
import { cn } from "./lib/utils.js";

type AssistantButtonVariant = "default" | "secondary" | "outline" | "ghost" | "destructive";
type AssistantButtonSize = "default" | "sm" | "icon";
type AssistantButtonProps = Omit<React.ComponentProps<"button">, "color"> & {
  variant?: AssistantButtonVariant;
  size?: AssistantButtonSize;
};

export function Button({
  className,
  variant = "default",
  size = "default",
  disabled,
  title,
  ...props
}: AssistantButtonProps) {
  const heroVariant = variant === "default"
    ? "primary"
    : variant === "destructive"
      ? "danger"
      : variant;
  const heroSize = size === "default" ? "md" : size === "icon" ? "md" : size;
  return (
    <HeroButton
      className={cn(
        size === "icon" && "shrink-0",
        className,
      )}
      variant={heroVariant}
      size={heroSize}
      isIconOnly={size === "icon"}
      isDisabled={disabled}
      title={title ?? (size === "icon" && typeof props["aria-label"] === "string"
        ? props["aria-label"]
        : undefined)}
      {...props}
    />
  );
}

export function ActionPopover({
  label,
  heading,
  trigger,
  triggerClassName,
  children,
  className,
  open,
  onOpenChange,
}: {
  label: string;
  heading?: React.ReactNode;
  trigger?: React.ReactNode;
  triggerClassName?: string;
  children: React.ReactNode;
  className?: string;
  open?: boolean;
  onOpenChange?(open: boolean): void;
}) {
  return (
    <HeroPopover.Root isOpen={open} onOpenChange={onOpenChange}>
      <HeroPopover.Trigger
        className={cn(
          "inline-flex size-11 min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-[var(--radius-control)] outline-none transition-colors hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring",
          triggerClassName,
        )}
        aria-label={label}
        title={label}
      >
        {trigger ?? <MoreHorizontal className="size-4" aria-hidden="true" />}
      </HeroPopover.Trigger>
      <HeroPopover.Content
        className={cn(
          "z-50 w-[min(18rem,calc(100vw-2rem))]",
          className,
        )}
        placement="bottom end"
        offset={8}
      >
        <HeroPopover.Dialog>
          {heading ? (
            <HeroPopover.Heading className="mb-3">
              {heading}
            </HeroPopover.Heading>
          ) : null}
          {children}
        </HeroPopover.Dialog>
      </HeroPopover.Content>
    </HeroPopover.Root>
  );
}

export function IconTooltip({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <HeroTooltip.Root delay={350}>
      <HeroTooltip.Trigger className="rounded-[var(--radius-control)]">
        {children}
      </HeroTooltip.Trigger>
      <HeroTooltip.Content showArrow>{label}</HeroTooltip.Content>
    </HeroTooltip.Root>
  );
}

export function Badge({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <HeroChip
      className={className}
      {...props}
    />
  );
}

export function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <HeroTextArea
      className={cn(
        "w-full resize-none",
        className,
      )}
      {...props}
    />
  );
}

export function Input({ className, ...props }: React.ComponentProps<"input">) {
  return (
    <HeroInput
      className={cn(
        "w-full",
        className,
      )}
      {...props}
    />
  );
}

export function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return <div className={cn("animate-pulse rounded-md bg-secondary", className)} {...props} />;
}

export function Sidebar({ className, ...props }: React.ComponentProps<"aside">) {
  return <aside className={cn("flex min-h-0 flex-col bg-sidebar text-sidebar-foreground", className)} {...props} />;
}

export function Message({ className, ...props }: React.ComponentProps<"article">) {
  return <article className={cn("group/message flex w-full flex-col gap-1", className)} {...props} />;
}

export function Bubble({ className, ...props }: React.ComponentProps<"div">) {
  return <div className={cn("max-w-[min(46rem,92%)] whitespace-pre-wrap rounded-[var(--radius-message)] px-4 py-3 text-sm leading-6", className)} {...props} />;
}

/**
 * Presentation-only conversation primitives adapted from Vercel AI Elements
 * (Apache-2.0). See docs/ui-component-provenance.md for attribution and the
 * runtime ownership boundary.
 */
export function Conversation({ className, ...props }: React.ComponentProps<"section">) {
  return <section className={cn("flex min-h-0 flex-1 flex-col", className)} {...props} />;
}

export function PromptInput({ className, ...props }: React.ComponentProps<"div">) {
  return <div className={cn("rounded-[var(--radius-composer)] bg-secondary/80 p-2", className)} {...props} />;
}

export function Reasoning({ className, children, ...props }: React.ComponentProps<"details">) {
  return (
    <details className={cn("group/reasoning rounded-xl bg-secondary/60 px-3 py-2 text-sm", className)} {...props}>
      <summary className="min-h-11 cursor-pointer content-center text-muted-foreground">Reasoning</summary>
      <div className="py-3 text-muted-foreground">{children}</div>
    </details>
  );
}

export function Sources({ className, children, ...props }: React.ComponentProps<"aside">) {
  return <aside className={cn("flex flex-wrap gap-2 text-xs text-muted-foreground", className)} aria-label="Sources" {...props}>{children}</aside>;
}

export function ToolCard({ className, ...props }: React.ComponentProps<"article">) {
  return <article className={cn("rounded-xl bg-secondary/70 p-3", className)} {...props} />;
}

export function ResponseActions({ className, ...props }: React.ComponentProps<"div">) {
  return <div className={cn("flex min-h-11 items-center gap-1 opacity-80 transition-opacity group-hover/message:opacity-100 group-focus-within/message:opacity-100", className)} {...props} />;
}

export function MessageScrollerProvider(props: React.ComponentProps<typeof HeadlessMessageScroller.Provider>) {
  return <HeadlessMessageScroller.Provider {...props} />;
}

export function MessageScroller({ className, ...props }: React.ComponentProps<typeof HeadlessMessageScroller.Root>) {
  return <HeadlessMessageScroller.Root className={cn("relative flex min-h-0 flex-1 flex-col overflow-hidden", className)} {...props} />;
}

export function MessageScrollerViewport({ className, ...props }: React.ComponentProps<typeof HeadlessMessageScroller.Viewport>) {
  return <HeadlessMessageScroller.Viewport className={cn("flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain", className)} {...props} />;
}

export function MessageScrollerContent({ className, spacerClassName, ...props }: React.ComponentProps<typeof HeadlessMessageScroller.Content>) {
  return <HeadlessMessageScroller.Content className={cn("mx-auto flex w-full max-w-4xl flex-col gap-4 px-4 py-6", className)} spacerClassName={cn("min-h-8", spacerClassName)} {...props} />;
}

export function MessageScrollerItem({ className, ...props }: React.ComponentProps<typeof HeadlessMessageScroller.Item>) {
  return <HeadlessMessageScroller.Item className={cn("w-full scroll-mt-6", className)} {...props} />;
}

export function MessageScrollerButton({ className, children, ...props }: React.ComponentProps<typeof HeadlessMessageScroller.Button>) {
  return (
    <HeadlessMessageScroller.Button
      className={cn("absolute bottom-3 left-1/2 z-10 inline-flex -translate-x-1/2 items-center gap-2 rounded-full bg-foreground px-3 py-2 text-xs font-medium text-background shadow-[var(--shadow-floating)] inert:pointer-events-none inert:opacity-0", className)}
      {...props}
    >
      {children ?? <><ArrowDown className="size-3.5" />Jump to latest</>}
    </HeadlessMessageScroller.Button>
  );
}

const TRANSCRIPT_VIRTUALIZATION_THRESHOLD = 200;
const TRANSCRIPT_FIRST_ITEM_INDEX = 1_000_000_000;
const TRANSCRIPT_PREVIOUS_ITEM_PEEK = 64;

type TranscriptVirtuosoContext = {
  busy: boolean;
  contentClassName?: string;
  header?: React.ReactNode;
};

const TranscriptVirtuosoList = React.forwardRef<
  HTMLDivElement,
  React.ComponentProps<"div"> & { context: TranscriptVirtuosoContext }
>(function TranscriptVirtuosoList({ className, context, ...props }, ref) {
  return (
    <div
      {...props}
      ref={ref}
      role="log"
      aria-busy={context.busy}
      aria-live="off"
      aria-relevant="additions"
      className={cn(
        "mx-auto w-full max-w-4xl px-4 py-6",
        context.contentClassName,
        className,
      )}
    />
  );
});

function TranscriptVirtuosoHeader({ context }: { context: TranscriptVirtuosoContext }) {
  return context.header ? <div className="mx-auto w-full max-w-4xl px-4 pt-4">{context.header}</div> : null;
}

const transcriptVirtuosoComponents: VirtuosoComponents<unknown, TranscriptVirtuosoContext> = {
  Header: TranscriptVirtuosoHeader,
  List: TranscriptVirtuosoList,
};

export type ConversationTranscriptProps<Item> = {
  items: readonly Item[];
  getItemKey(item: Item): string;
  isItemAnchor(item: Item): boolean;
  renderItem(item: Item, index: number): React.ReactNode;
  busy?: boolean;
  className?: string;
  contentClassName?: string;
  header?: React.ReactNode;
  virtualizationThreshold?: number;
  "aria-label"?: string;
};

/**
 * Shared shipping transcript boundary. Short conversations retain AI Elements'
 * message-scroller behavior; long histories use react-virtuoso without changing
 * message presentation, identity, or transport ownership.
 */
export function ConversationTranscript<Item>({
  items,
  getItemKey,
  isItemAnchor,
  renderItem,
  busy = false,
  className,
  contentClassName,
  header,
  virtualizationThreshold = TRANSCRIPT_VIRTUALIZATION_THRESHOLD,
  "aria-label": ariaLabel = "Messages",
}: ConversationTranscriptProps<Item>) {
  if (items.length <= virtualizationThreshold) {
    return (
      <MessageScrollerProvider
        autoScroll
        defaultScrollPosition="last-anchor"
        scrollPreviousItemPeek={TRANSCRIPT_PREVIOUS_ITEM_PEEK}
      >
        <MessageScroller className={className}>
          <MessageScrollerViewport aria-label={ariaLabel}>
            <MessageScrollerContent aria-busy={busy} className={contentClassName}>
              {header}
              {items.map((item, index) => (
                <MessageScrollerItem
                  key={getItemKey(item)}
                  messageId={getItemKey(item)}
                  scrollAnchor={isItemAnchor(item)}
                >
                  {renderItem(item, index)}
                </MessageScrollerItem>
              ))}
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton />
        </MessageScroller>
      </MessageScrollerProvider>
    );
  }

  return (
    <VirtualizedConversationTranscript
      items={items}
      getItemKey={getItemKey}
      isItemAnchor={isItemAnchor}
      renderItem={renderItem}
      busy={busy}
      className={className}
      contentClassName={contentClassName}
      header={header}
      aria-label={ariaLabel}
    />
  );
}

function VirtualizedConversationTranscript<Item>({
  items,
  getItemKey,
  isItemAnchor,
  renderItem,
  busy,
  className,
  contentClassName,
  header,
  "aria-label": ariaLabel,
}: Omit<ConversationTranscriptProps<Item>, "virtualizationThreshold">) {
  const virtuosoRef = React.useRef<VirtuosoHandle>(null);
  const atBottomRef = React.useRef(true);
  const anchoredMessageIdRef = React.useRef<string | null>(null);
  const committedKeysRef = React.useRef<readonly string[]>([]);
  const prefersReducedMotion = usePrefersReducedMotion();
  const [atBottom, setAtBottom] = React.useState(true);
  const tracker = useTranscriptIndexTracker(items, getItemKey);
  const lastAnchorIndex = findLastIndex(items, isItemAnchor);
  const context = React.useMemo<TranscriptVirtuosoContext>(() => ({
    busy: busy ?? false,
    contentClassName,
    header,
  }), [busy, contentClassName, header]);

  React.useLayoutEffect(() => {
    const nextKeys = tracker.keys;
    const previousKeys = committedKeysRef.current;
    const previousLength = previousKeys.length;
    const appendedWithoutReplacement = previousLength > 0
      && nextKeys.length > previousLength
      && previousKeys.every((key, index) => nextKeys[index] === key);
    const previousFirstInNext = previousLength > 0
      ? nextKeys.indexOf(previousKeys[0]!)
      : -1;
    const prependedWithoutReplacement = previousFirstInNext > 0
      && previousKeys.every((key, index) => nextKeys[previousFirstInNext + index] === key);
    const sameMessages = previousLength === nextKeys.length
      && previousKeys.every((key, index) => nextKeys[index] === key);
    const replacedConversation = previousLength > 0
      && !appendedWithoutReplacement
      && !prependedWithoutReplacement
      && !sameMessages;

    if (replacedConversation) {
      const replacementIndex = lastAnchorIndex >= 0
        ? lastAnchorIndex
        : Math.max(0, items.length - 1);
      anchoredMessageIdRef.current = lastAnchorIndex >= 0
        ? nextKeys[replacementIndex] ?? null
        : null;
      virtuosoRef.current?.scrollToIndex({
        index: tracker.firstItemIndex + replacementIndex,
        align: lastAnchorIndex >= 0 ? "start" : "end",
        offset: lastAnchorIndex >= 0 ? -TRANSCRIPT_PREVIOUS_ITEM_PEEK : undefined,
        behavior: "auto",
      });
    } else if (appendedWithoutReplacement) {
      const appendedAnchorOffset = items
        .slice(previousLength)
        .findIndex(isItemAnchor);
      if (appendedAnchorOffset >= 0) {
        const anchorIndex = previousLength + appendedAnchorOffset;
        anchoredMessageIdRef.current = nextKeys[anchorIndex] ?? null;
        virtuosoRef.current?.scrollToIndex({
          index: tracker.firstItemIndex + anchorIndex,
          align: "start",
          offset: -TRANSCRIPT_PREVIOUS_ITEM_PEEK,
          behavior: "auto",
        });
      }
    }

    const anchoredMessageId = anchoredMessageIdRef.current;
    if (anchoredMessageId && !prependedWithoutReplacement && !replacedConversation) {
      const anchorIndex = nextKeys.indexOf(anchoredMessageId);
      if (anchorIndex >= 0) {
        virtuosoRef.current?.scrollToIndex({
          index: tracker.firstItemIndex + anchorIndex,
          align: "start",
          offset: -TRANSCRIPT_PREVIOUS_ITEM_PEEK,
          behavior: "auto",
        });
      } else {
        anchoredMessageIdRef.current = null;
      }
    } else if (
      previousLength > 0
      && !prependedWithoutReplacement
      && (appendedWithoutReplacement || sameMessages)
      && atBottomRef.current
    ) {
      virtuosoRef.current?.autoscrollToBottom();
    }

    committedKeysRef.current = nextKeys;
  }, [isItemAnchor, items, lastAnchorIndex, tracker.firstItemIndex, tracker.keys]);

  const userScrollIntent = React.useCallback(() => {
    anchoredMessageIdRef.current = null;
  }, []);

  const handleAtBottomChange = React.useCallback((nextAtBottom: boolean) => {
    atBottomRef.current = nextAtBottom;
    setAtBottom(nextAtBottom);
  }, []);

  return (
    <div
      className={cn("relative flex min-h-0 flex-1 flex-col overflow-hidden", className)}
      data-transcript-mode="virtualized"
      data-transcript-total={items.length}
    >
      <Virtuoso<Item, TranscriptVirtuosoContext>
        ref={virtuosoRef}
        className="min-h-0 flex-1 overscroll-contain"
        role="region"
        aria-label={ariaLabel}
        tabIndex={0}
        data-testid="virtualized-conversation-transcript"
        data-total-count={items.length}
        data-first-item-index={tracker.firstItemIndex}
        components={transcriptVirtuosoComponents as VirtuosoComponents<Item, TranscriptVirtuosoContext>}
        context={context}
        data={items}
        computeItemKey={(_index, item) => getItemKey(item)}
        firstItemIndex={tracker.firstItemIndex}
        initialItemCount={12}
        initialTopMostItemIndex={lastAnchorIndex >= 0
          ? {
              index: tracker.firstItemIndex + lastAnchorIndex,
              align: "start",
              offset: -TRANSCRIPT_PREVIOUS_ITEM_PEEK,
            }
          : {
              index: tracker.firstItemIndex + Math.max(0, items.length - 1),
              align: "end",
            }}
        defaultItemHeight={104}
        minOverscanItemCount={{ top: 3, bottom: 4 }}
        followOutput={(isAtBottom) => isAtBottom ? "auto" : false}
        atBottomThreshold={8}
        atBottomStateChange={handleAtBottomChange}
        onWheel={userScrollIntent}
        onTouchMove={userScrollIntent}
        onKeyDown={(event) => {
          if (["ArrowDown", "ArrowUp", "End", "Home", "PageDown", "PageUp", " "].includes(event.key)) {
            userScrollIntent();
          }
        }}
        itemContent={(absoluteIndex, item) => {
          const index = absoluteIndex - tracker.firstItemIndex;
          return (
            <div
              className="w-full scroll-mt-6 py-2 first:pt-0 last:pb-0"
              data-message-id={getItemKey(item)}
              data-scroll-anchor={isItemAnchor(item) ? "true" : "false"}
              role="article"
              aria-posinset={index + 1}
              aria-setsize={items.length}
            >
              {renderItem(item, index)}
            </div>
          );
        }}
      />
      {!atBottom ? (
        <button
          type="button"
          className="absolute bottom-3 left-1/2 z-10 inline-flex min-h-11 -translate-x-1/2 items-center gap-2 rounded-full bg-foreground px-4 text-xs font-medium text-background shadow-[var(--shadow-floating)]"
          onClick={() => {
            anchoredMessageIdRef.current = null;
            virtuosoRef.current?.scrollToIndex({
              index: tracker.firstItemIndex + Math.max(0, items.length - 1),
              align: "end",
              behavior: prefersReducedMotion ? "auto" : "smooth",
            });
          }}
        >
          <ArrowDown className="size-3.5" />
          Jump to latest
        </button>
      ) : null}
    </div>
  );
}

function useTranscriptIndexTracker<Item>(
  items: readonly Item[],
  getItemKey: (item: Item) => string,
): { firstItemIndex: number; keys: readonly string[] } {
  const trackerRef = React.useRef<{
    firstItemIndex: number;
    keys: readonly string[];
  }>({
    firstItemIndex: TRANSCRIPT_FIRST_ITEM_INDEX,
    keys: [],
  });
  const keys = items.map(getItemKey);
  const previous = trackerRef.current;
  let firstItemIndex = previous.firstItemIndex;

  if (previous.keys.length > 0 && keys.length > 0) {
    const previousFirstInNext = keys.indexOf(previous.keys[0]!);
    const nextFirstInPrevious = previous.keys.indexOf(keys[0]!);
    if (
      previousFirstInNext >= 0
      && overlapMatches(previous.keys, keys, 0, previousFirstInNext)
    ) {
      firstItemIndex = previous.firstItemIndex - previousFirstInNext;
    } else if (
      nextFirstInPrevious >= 0
      && overlapMatches(previous.keys, keys, nextFirstInPrevious, 0)
    ) {
      firstItemIndex = previous.firstItemIndex + nextFirstInPrevious;
    } else {
      firstItemIndex = TRANSCRIPT_FIRST_ITEM_INDEX;
    }
  }

  const next = { firstItemIndex, keys };
  trackerRef.current = next;
  return next;
}

function overlapMatches(
  previous: readonly string[],
  next: readonly string[],
  previousOffset: number,
  nextOffset: number,
): boolean {
  const overlapLength = Math.min(
    previous.length - previousOffset,
    next.length - nextOffset,
  );
  for (let index = 0; index < overlapLength; index += 1) {
    if (previous[previousOffset + index] !== next[nextOffset + index]) return false;
  }
  return overlapLength > 0;
}

function findLastIndex<Item>(
  items: readonly Item[],
  predicate: (item: Item) => boolean,
): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (predicate(items[index]!)) return index;
  }
  return -1;
}

function usePrefersReducedMotion(): boolean {
  const [prefersReducedMotion, setPrefersReducedMotion] = React.useState(() =>
    typeof window !== "undefined"
      && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

  React.useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setPrefersReducedMotion(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  return prefersReducedMotion;
}

export type ConversationSyncState = "current" | "syncing" | "queued" | "offline" | "error";

const conversationSyncPresentation: Record<
  ConversationSyncState,
  {
    label: string;
    icon: typeof Check;
    className: string;
  }
> = {
  current: {
    label: "Up to date",
    icon: Check,
    className: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
  },
  syncing: {
    label: "Syncing",
    icon: RefreshCw,
    className: "bg-primary/12 text-foreground",
  },
  queued: {
    label: "Queued",
    icon: Clock3,
    className: "bg-amber-500/12 text-amber-700 dark:text-amber-300",
  },
  offline: {
    label: "Host offline",
    icon: WifiOff,
    className: "bg-secondary text-muted-foreground",
  },
  error: {
    label: "Sync error",
    icon: CircleAlert,
    className: "bg-destructive/12 text-destructive",
  },
};

export function ConversationSyncBadge({
  state,
  label,
  queuedCount,
  className,
  ...props
}: Omit<React.ComponentProps<"span">, "children"> & {
  state: ConversationSyncState;
  label?: string;
  queuedCount?: number;
}) {
  const presentation = conversationSyncPresentation[state];
  const Icon = presentation.icon;
  const visibleLabel = label
    ?? (state === "queued" && queuedCount !== undefined
      ? `${queuedCount} queued`
      : presentation.label);
  return (
    <span
      className={cn(
        "inline-flex min-h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium",
        presentation.className,
        className,
      )}
      data-sync-state={state}
      role="status"
      aria-live="polite"
      {...props}
    >
      <Icon
        className={cn("size-3.5 shrink-0", state === "syncing" && "motion-safe:animate-spin")}
        aria-hidden="true"
      />
      <span>{visibleLabel}</span>
    </span>
  );
}

export function ConversationList({
  selectedConversationId,
  onConversationSelect,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof ListBox>, "children" | "selectedKeys" | "selectionMode" | "onAction" | "onSelectionChange"> & {
  selectedConversationId?: string;
  onConversationSelect?(conversationId: string): void;
  children: React.ReactNode;
}) {
  return (
    <ListBox
      className={cn("min-h-0 space-y-1 overflow-y-auto p-1 outline-none", className)}
      aria-label="Conversation history"
      selectionMode="single"
      selectedKeys={selectedConversationId ? new Set([selectedConversationId]) : new Set()}
      onSelectionChange={(keys: "all" | Set<React.Key>) => {
        if (keys === "all") return;
        const selected = [...keys].at(-1);
        if (selected !== undefined) onConversationSelect?.(String(selected));
      }}
      {...props}
    >
      {children}
    </ListBox>
  );
}

export function ConversationListItem({
  id,
  title,
  description,
  timestamp,
  dateTime,
  unreadCount = 0,
  syncState,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof ListBox.Item>, "id" | "children" | "textValue"> & {
  id: string;
  title: string;
  description?: string;
  timestamp?: string;
  dateTime?: string;
  unreadCount?: number;
  syncState?: Exclude<ConversationSyncState, "current">;
  children?: React.ReactNode;
}) {
  return (
    <ListBox.Item
      id={id}
      textValue={title}
      className={cn(
        "group/conversation min-h-14 cursor-pointer rounded-xl px-3 py-2.5 outline-none transition-colors",
        "data-[hovered=true]:bg-secondary data-[focused=true]:bg-secondary data-[focus-visible=true]:ring-2 data-[focus-visible=true]:ring-ring",
        "data-[selected=true]:bg-secondary data-[selected=true]:text-foreground",
        className,
      )}
      {...props}
    >
      {({ isSelected }: { isSelected: boolean }) => (
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1">
          <strong className="truncate text-sm font-medium">{title}</strong>
          {timestamp ? (
            <time className="text-[11px] text-muted-foreground" dateTime={dateTime}>
              {timestamp}
            </time>
          ) : null}
          {description ? (
            <span className="truncate text-xs text-muted-foreground">{description}</span>
          ) : <span />}
          <span className="flex min-w-5 items-center justify-end gap-1.5">
            {syncState ? (
              <ConversationListStatus state={syncState} />
            ) : null}
            {unreadCount > 0 ? (
              <span
                className="inline-flex min-w-5 items-center justify-center rounded-full bg-primary px-1.5 py-0.5 text-[10px] font-semibold text-primary-foreground"
                aria-label={`${unreadCount} unread ${unreadCount === 1 ? "message" : "messages"}`}
              >
                {unreadCount > 99 ? "99+" : unreadCount}
              </span>
            ) : null}
            {isSelected ? <span className="sr-only">Current conversation</span> : null}
          </span>
          {children ? <div className="col-span-2 mt-1">{children}</div> : null}
        </div>
      )}
    </ListBox.Item>
  );
}

function ConversationListStatus({
  state,
}: {
  state: Exclude<ConversationSyncState, "current">;
}) {
  const presentation = conversationSyncPresentation[state];
  const Icon = presentation.icon;
  return (
    <span title={presentation.label} aria-label={presentation.label}>
      <Icon
        className={cn(
          "size-3.5 text-muted-foreground",
          state === "error" && "text-destructive",
          state === "syncing" && "motion-safe:animate-spin",
        )}
        aria-hidden="true"
      />
    </span>
  );
}

export type MessageDeliveryState =
  | "queued"
  | "sending"
  | "accepted"
  | "delivered"
  | "failed"
  | "cancelled";

const messageDeliveryPresentation: Record<
  MessageDeliveryState,
  {
    label: string;
    icon: typeof Check;
    className: string;
  }
> = {
  queued: {
    label: "Queued",
    icon: Clock3,
    className: "text-amber-700 dark:text-amber-300",
  },
  sending: {
    label: "Sending",
    icon: Send,
    className: "text-muted-foreground",
  },
  accepted: {
    label: "Accepted by host",
    icon: Check,
    className: "text-muted-foreground",
  },
  delivered: {
    label: "Delivered",
    icon: CheckCheck,
    className: "text-emerald-700 dark:text-emerald-300",
  },
  failed: {
    label: "Delivery failed",
    icon: CircleAlert,
    className: "text-destructive",
  },
  cancelled: {
    label: "Cancelled",
    icon: Ban,
    className: "text-muted-foreground",
  },
};

export function MessageDeliveryStatus({
  state,
  label,
  className,
  ...props
}: Omit<React.ComponentProps<"span">, "children"> & {
  state: MessageDeliveryState;
  label?: string;
}) {
  const presentation = messageDeliveryPresentation[state];
  const Icon = presentation.icon;
  return (
    <span
      className={cn(
        "inline-flex min-h-6 items-center gap-1 text-[11px] font-medium",
        presentation.className,
        className,
      )}
      role={state === "failed" ? "alert" : "status"}
      aria-live={state === "failed" ? "assertive" : "polite"}
      {...props}
    >
      <Icon
        className={cn("size-3.5", state === "sending" && "motion-safe:animate-pulse")}
        aria-hidden="true"
      />
      {label ?? presentation.label}
    </span>
  );
}

export function ConversationHeader({
  title,
  subtitle,
  syncState,
  syncLabel,
  queuedCount,
  leading,
  navigation,
  actions,
  className,
  ...props
}: Omit<React.ComponentProps<"header">, "title"> & {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  syncState?: ConversationSyncState;
  syncLabel?: string;
  queuedCount?: number;
  leading?: React.ReactNode;
  navigation?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <header
      className={cn(
        "flex min-h-14 items-center gap-3 bg-surface/90 px-3 py-2 sm:px-4",
        className,
      )}
      {...props}
    >
      {leading ? <div className="conversation-header-leading shrink-0">{leading}</div> : null}
      {navigation ? (
        <div className="conversation-header-title min-w-0 flex-1">
          <h1 className="sr-only">{title}</h1>
          {navigation}
        </div>
      ) : (
        <div className="conversation-header-title min-w-0 flex-1">
          <h1 className="truncate text-sm font-semibold sm:text-base">{title}</h1>
          {subtitle ? <p className="truncate text-xs text-muted-foreground">{subtitle}</p> : null}
        </div>
      )}
      {syncState ? (
        <ConversationSyncBadge
          className="conversation-header-sync shrink-0"
          state={syncState}
          label={syncLabel}
          queuedCount={queuedCount}
        />
      ) : null}
      {actions ? <div className="conversation-header-actions flex shrink-0 items-center gap-1">{actions}</div> : null}
    </header>
  );
}

export function ConversationLoadingState({
  variant = "transcript",
  rows,
  label,
  className,
  ...props
}: React.ComponentProps<"section"> & {
  variant?: "catalog" | "transcript";
  rows?: number;
  label?: string;
}) {
  const visibleRows = Math.min(12, Math.max(1, rows ?? (variant === "catalog" ? 6 : 3)));
  const visibleLabel = label
    ?? (variant === "catalog" ? "Loading conversations" : "Loading conversation history");
  const transcriptWidths = ["w-3/5", "w-4/5", "w-2/5", "w-3/4"] as const;
  return (
    <section
      className={cn(
        "flex min-h-0 flex-col gap-3",
        variant === "transcript" && "mx-auto w-full max-w-4xl px-4 py-6",
        variant === "catalog" && "p-1",
        className,
      )}
      role="status"
      aria-live="polite"
      aria-busy="true"
      aria-label={visibleLabel}
      {...props}
    >
      <span className="sr-only">{visibleLabel}</span>
      {Array.from({ length: visibleRows }, (_, index) => (
        variant === "catalog" ? (
          <div
            key={index}
            className="grid min-h-16 grid-cols-[minmax(0,1fr)_3rem] gap-x-3 gap-y-2 rounded-2xl border border-transparent p-3"
            aria-hidden="true"
          >
            <Skeleton className="h-4 w-3/5" />
            <Skeleton className="h-3 w-full" />
            <Skeleton className="h-3 w-4/5" />
          </div>
        ) : (
          <div
            key={index}
            className={cn("flex", index % 3 === 1 ? "justify-end" : "justify-start")}
            aria-hidden="true"
          >
            <Skeleton
              className={cn(
                "h-16 rounded-[var(--radius-message)]",
                transcriptWidths[index % transcriptWidths.length],
              )}
            />
          </div>
        )
      ))}
    </section>
  );
}

export function ConversationEmptyState({
  title = "Start a new conversation",
  description = "Ask a question or choose a suggestion below.",
  icon,
  action,
  suggestions,
  className,
  ...props
}: Omit<React.ComponentProps<"section">, "title"> & {
  title?: React.ReactNode;
  description?: React.ReactNode;
  icon?: React.ReactNode;
  action?: React.ReactNode;
  suggestions?: React.ReactNode;
}) {
  const titleId = React.useId();
  return (
    <section
      className={cn(
        "mx-auto flex min-h-64 w-full max-w-xl flex-1 flex-col items-center justify-center px-6 py-12 text-center",
        className,
      )}
      aria-labelledby={titleId}
      {...props}
    >
      {icon ? <div className="mb-3 text-muted-foreground">{icon}</div> : null}
      <h2 id={titleId} className="text-sm font-medium text-foreground">{title}</h2>
      <p className="mt-1 max-w-xs text-sm text-muted-foreground">{description}</p>
      {action ? <div className="mt-5">{action}</div> : null}
      {suggestions ? <div className="mt-6 flex w-full flex-wrap justify-center gap-2">{suggestions}</div> : null}
    </section>
  );
}

export type ConversationNoticeState =
  | "offline"
  | "syncing"
  | "queued"
  | "failure"
  | "conflict"
  | "reset";

const conversationNoticePresentation: Record<
  ConversationNoticeState,
  {
    title: string;
    description: string;
    icon: typeof WifiOff;
    className: string;
  }
> = {
  offline: {
    title: "Agent host offline",
    description: "Cached history is still available. New messages will remain queued until the host reconnects.",
    icon: WifiOff,
    className: "bg-secondary/80",
  },
  syncing: {
    title: "Syncing conversation history",
    description: "Saved history remains available while this device catches up with the host.",
    icon: RefreshCw,
    className: "bg-primary/10",
  },
  queued: {
    title: "Changes queued for the host",
    description: "Your change is stored on this device and will be delivered when the host is reachable.",
    icon: Clock3,
    className: "bg-amber-500/12",
  },
  failure: {
    title: "Conversation could not be loaded",
    description: "Your cached history was not changed. Try syncing with the host again.",
    icon: CircleAlert,
    className: "bg-destructive/10",
  },
  conflict: {
    title: "Conversation changed on another device",
    description: "The cached version was not overwritten. Refresh the conversation before trying this change again.",
    icon: CircleAlert,
    className: "bg-amber-500/12",
  },
  reset: {
    title: "Conversation view reset",
    description: "The host history changed while this conversation was open. Reload the latest saved state.",
    icon: RotateCcw,
    className: "bg-primary/10",
  },
};

export function ConversationStateNotice({
  state,
  title,
  description,
  action,
  className,
  ...props
}: Omit<React.ComponentProps<"section">, "title"> & {
  state: ConversationNoticeState;
  title?: React.ReactNode;
  description?: React.ReactNode;
  action?: React.ReactNode;
}) {
  const presentation = conversationNoticePresentation[state];
  const titleId = React.useId();
  const descriptionId = React.useId();
  const Icon = presentation.icon;
  return (
    <section
      className={cn(
        "mx-auto flex w-[calc(100%-2rem)] max-w-3xl items-start gap-3 rounded-xl px-3 py-2.5",
        presentation.className,
        className,
      )}
      role={state === "failure" ? "alert" : "status"}
      aria-live={state === "failure" ? "assertive" : "polite"}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      {...props}
    >
      <div className="grid size-8 shrink-0 place-items-center rounded-lg bg-background/60">
        <Icon
          className={cn(
            "size-4",
            state === "failure" && "text-destructive",
            state === "syncing" && "motion-safe:animate-spin",
          )}
          aria-hidden="true"
        />
      </div>
      <div className="min-w-0 flex-1">
        <h2 id={titleId} className="text-sm font-semibold">{title ?? presentation.title}</h2>
        <p id={descriptionId} className="mt-1 text-xs leading-5 text-muted-foreground">
          {description ?? presentation.description}
        </p>
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </section>
  );
}

export function deterministicConversationTitle(
  summary: {
    title: string;
    titleSource: "user" | "generated" | "fallback";
    latestPreview?: string | null;
    latestMessageOrdinal?: string | null;
  },
  firstPrompt?: string | null,
): string {
  if (summary.titleSource !== "fallback" || summary.title.trim() !== "New conversation") {
    return summary.title.trim() || "New conversation";
  }
  const source = (firstPrompt || summary.latestPreview || "")
    .replaceAll(/\s+/g, " ")
    .trim();
  if (!source) return summary.latestMessageOrdinal ? "Untitled chat" : "New conversation";
  const codePoints = Array.from(source);
  if (codePoints.length <= 56) return source;
  const prefix = codePoints.slice(0, 56).join("");
  const wordBoundary = prefix.lastIndexOf(" ");
  const bounded = wordBoundary >= 32 ? prefix.slice(0, wordBoundary) : prefix;
  return `${bounded.trimEnd()}…`;
}

export function ConversationHistoryLoadMore({
  loading = false,
  hasMore = true,
  disabled,
  className,
  children,
  ...props
}: AssistantButtonProps & {
  loading?: boolean;
  hasMore?: boolean;
}) {
  if (!hasMore) {
    return (
      <div className={cn("flex min-h-11 items-center justify-center gap-2 text-xs text-muted-foreground", className)}>
        <Inbox className="size-3.5" aria-hidden="true" />
        Beginning of conversation
      </div>
    );
  }
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className={cn("mx-auto", className)}
      disabled={loading || disabled}
      aria-busy={loading}
      {...props}
    >
      {loading ? (
        <>
          <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
          Loading older messages
        </>
      ) : children ?? "Load older messages"}
    </Button>
  );
}

export { AlertDialog, Dialog, Drawer as HeroDrawer, HeroModal, Progress, Tabs, Toaster };
export { Dialog as Sheet };
