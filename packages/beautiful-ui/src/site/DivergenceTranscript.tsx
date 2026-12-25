import { useCallback, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { ConversationPart } from "@assistant/ui";
import { replyFailure, type BeautifulMessageData, type BeautifulMessageMetrics, type MessageFailure } from "./BeautifulMessage.js";

/* ─────────────────────────────────────────────────────────
 * DIVERGENCE — the in-history notice for a conversation whose
 * devices wrote while disconnected.
 *
 * The component is presentational. The projection (items, branches,
 * notice, device names) arrives from the replicated store; selection is
 * device-local UI state and is never synced. The types below are the
 * structural subset of `ReplicatedTranscript` that the UI reads, so the
 * contract stays a type-only dependency of core.
 * ───────────────────────────────────────────────────────── */

/** The message fields the divergence UI reads. `ReplicatedMessageView` satisfies it. */
export interface DivergenceMessageView {
  messageId: string;
  runState?: string | null;
}

export interface TranscriptMessageItem<M extends DivergenceMessageView = DivergenceMessageView> {
  kind: "message";
  key: string;
  message: M;
}

export interface TranscriptDivergenceItem<M extends DivergenceMessageView = DivergenceMessageView> {
  kind: "divergence";
  key: string;
  divergence: DivergenceView<M>;
}

export type TranscriptItem<M extends DivergenceMessageView = DivergenceMessageView> =
  | TranscriptMessageItem<M>
  | TranscriptDivergenceItem<M>;

export interface BranchView<M extends DivergenceMessageView = DivergenceMessageView> {
  branchId: string;
  /** Device names joined by " + ", for example "iPhone + ThinkPad". */
  label: string;
  deviceIds: readonly string[];
  range: { messageCount: number };
  /** Recursive: a branch may contain nested divergences. */
  items: readonly TranscriptItem<M>[];
}

export interface DivergenceView<M extends DivergenceMessageView = DivergenceMessageView> {
  /** Stable from "open" through "rejoined". */
  divergenceId: string;
  state: "open" | "rejoined";
  notice: { deviceNames: readonly string[] };
  branches: readonly BranchView<M>[];
}

/** Message shape the replicated projection carries; maps onto `BeautifulMessage`. */
export interface ReplicatedMessageLike extends DivergenceMessageView {
  role: "user" | "assistant" | "system";
  text: string;
  parts: readonly unknown[];
  status: "queued" | "streaming" | "final" | "cancelled" | "error";
  route?: string | null;
  executorDeviceName?: string | null;
  metrics?: BeautifulMessageMetrics | null;
  /** The turn this message belongs to; a reply shares its prompt's. */
  nodeId?: string;
  /** Set by `withFailuresOnPrompts`. */
  failure?: MessageFailure;
}

export const NOT_RUN_DIVERGED = "not_run_diverged";

export function toBeautifulMessage(message: ReplicatedMessageLike): BeautifulMessageData {
  return {
    id: message.messageId,
    role: message.role,
    text: message.text,
    parts: message.parts as readonly ConversationPart[],
    status: message.status === "queued" ? "pending" : message.status,
    ...(message.route ? { route: message.route } : {}),
    ...(message.executorDeviceName ? { executorDeviceName: message.executorDeviceName } : {}),
    ...(message.metrics ? { metrics: message.metrics } : {}),
    ...(message.failure ? { failure: message.failure } : {}),
  };
}

/** Only an error, or nothing at all: there is no answer to keep on screen. */
function answeredNothing(message: ReplicatedMessageLike): boolean {
  return !message.text.trim() && message.parts.every((part) =>
    ["error", "reasoning", "status"].includes((part as ConversationPart).kind));
}

/**
 * Moves the error of a reply that answered nothing onto the prompt above it and
 * drops the empty row. A partial answer keeps its row and its own mark.
 * `regenerated` names a failed reply already asked again: it and its prompt are
 * left out, so the new prompt takes their place while the removal is recorded.
 */
export function withFailuresOnPrompts<M extends ReplicatedMessageLike>(items: readonly TranscriptItem<M>[], regenerated?: string | null): TranscriptItem<M>[] {
  const shown: TranscriptItem<M>[] = [];
  for (const item of items) {
    if (item.kind === "divergence") {
      shown.push({ ...item, divergence: { ...item.divergence, branches: item.divergence.branches.map(
        (branch) => ({ ...branch, items: withFailuresOnPrompts(branch.items, regenerated) })) } });
      continue;
    }
    const { message } = item;
    const above = shown.at(-1);
    const prompt = above?.kind === "message" && above.message.role === "user" && message.role === "assistant"
      && above.message.nodeId === message.nodeId ? above : undefined;
    if (regenerated && message.messageId === regenerated) {
      if (prompt) shown.pop();
      continue;
    }
    const failure = prompt && answeredNothing(message) ? replyFailure(toBeautifulMessage(message)) : undefined;
    if (prompt && failure) shown[shown.length - 1] = { ...prompt, message: { ...prompt.message, failure } };
    else shown.push(item);
  }
  return shown;
}

/**
 * Regenerate for the newest reply. While it is being asked again nothing moves;
 * once the new prompt is recorded, `regenerated` names the failed reply to leave out.
 */
export function useRegenerate(newestMessageId: string | undefined, onRetry?: (messageId: string) => void | Promise<void>) {
  const [asked, setAsked] = useState<string | null>(null);
  const regenerate = async (messageId: string) => {
    if (!onRetry || asked === messageId) return;
    setAsked(messageId);
    // The caller reports the failure; the failed exchange stays and can be asked again.
    try { await onRetry(messageId); } catch { setAsked(null); }
  };
  return {
    regenerated: asked && asked !== newestMessageId ? asked : null,
    /** Offered only on the newest message: an older one cannot be answered in its place. */
    regenerateFor: (message: BeautifulMessageData) => {
      const failed = message.failure?.messageId ?? (message.role === "assistant" && message.status === "error" ? message.id : undefined);
      return onRetry && failed && failed === newestMessageId && failed !== asked ? () => regenerate(failed) : undefined;
    },
  };
}

/**
 * Saved rows the conversation does not show. A worker's saved report stays in
 * history for the worker's status, but only what the agent says about it is
 * shown. Hermes' answer to the app naming its Bot Chat is bookkeeping that
 * earlier versions saved as a reply.
 */
export function isBookkeepingRow(message: { messageId?: string; id?: string; role: string; text?: string }): boolean {
  const id = message.messageId ?? message.id ?? "";
  return message.role === "system" && id.startsWith("task-report:")
    || id.startsWith("hermes-completion:") && message.text?.trim() === "Session title set: Bot Chat";
}

export function withoutBookkeepingRows<M extends DivergenceMessageView & { role: string; text?: string }>(items: readonly TranscriptItem<M>[]): TranscriptItem<M>[] {
  return items.flatMap((item): TranscriptItem<M>[] => item.kind === "message"
    ? isBookkeepingRow(item.message) ? [] : [item]
    : [{ ...item, divergence: { ...item.divergence, branches: item.divergence.branches.map(
        (branch) => ({ ...branch, items: withoutBookkeepingRows(branch.items) })) } }]);
}

/** "A", "A and B", "A, B and C". */
export function joinDeviceNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** Default branch: the viewing device's own, else the first. */
export function defaultBranchId(divergence: Pick<DivergenceView, "branches">, viewingDeviceId?: string | null): string {
  const own = viewingDeviceId ? divergence.branches.find((branch) => branch.deviceIds.includes(viewingDeviceId)) : undefined;
  return (own ?? divergence.branches[0]!).branchId;
}

export interface DivergenceSelection {
  /** The branch shown for this divergence: the user's pick if still present, else the default. */
  branchIdFor(divergence: Pick<DivergenceView, "divergenceId" | "branches">): string;
  select(divergenceId: string, branchId: string): void;
}

/**
 * Device-local selection (`DivergenceSelectionState`). Hold it above any
 * virtualized list so a choice survives unmounting, and across open to
 * rejoined, because `divergenceId` does not change.
 */
export function useDivergenceSelection(viewingDeviceId?: string | null): DivergenceSelection {
  const [picked, setPicked] = useState<Readonly<Record<string, string>>>({});
  const branchIdFor = useCallback((divergence: Pick<DivergenceView, "divergenceId" | "branches">) => {
    const choice = picked[divergence.divergenceId];
    return choice && divergence.branches.some((branch) => branch.branchId === choice)
      ? choice
      : defaultBranchId(divergence, viewingDeviceId);
  }, [picked, viewingDeviceId]);
  const select = useCallback((divergenceId: string, branchId: string) => {
    setPicked((current) => current[divergenceId] === branchId ? current : { ...current, [divergenceId]: branchId });
  }, []);
  return { branchIdFor, select };
}

export interface TranscriptItemsProps<M extends DivergenceMessageView> {
  items: readonly TranscriptItem<M>[];
  selection: DivergenceSelection;
  renderMessage(message: M): ReactNode;
  /** Offered on prompts the agent never ran because history diverged. */
  onAskAgain?(message: M): void;
}

/** Renders projection items; the continuation after a divergence is simply the next item. */
export function TranscriptItems<M extends DivergenceMessageView>({ items, ...rest }: TranscriptItemsProps<M>) {
  return <>{items.map((item) => <TranscriptItemView key={item.key} item={item} {...rest} />)}</>;
}

/** One projection item. Use this as a virtualized list's `itemContent`. */
export function TranscriptItemView<M extends DivergenceMessageView>({ item, selection, renderMessage, onAskAgain }: Omit<TranscriptItemsProps<M>, "items"> & { item: TranscriptItem<M> }) {
  if (item.kind === "message") {
    const { message } = item;
    return <>
      {renderMessage(message)}
      {message.runState === NOT_RUN_DIVERGED ? <NotRun onAskAgain={onAskAgain ? () => onAskAgain(message) : undefined} /> : null}
    </>;
  }
  return <DivergenceNotice divergence={item.divergence} selection={selection} renderMessage={renderMessage} onAskAgain={onAskAgain} />;
}

function NotRun({ onAskAgain }: { onAskAgain?: () => void }) {
  return <div className="divergence-notrun">
    <span>Not run</span>
    {onAskAgain ? <button type="button" className="divergence-ask-again" onClick={onAskAgain}>Ask again</button> : null}
  </div>;
}

export function DivergenceNotice<M extends DivergenceMessageView>({ divergence, selection, renderMessage, onAskAgain }: {
  divergence: DivergenceView<M>;
  selection: DivergenceSelection;
  renderMessage(message: M): ReactNode;
  onAskAgain?(message: M): void;
}) {
  const id = useId();
  const noticeId = `${id}-notice`;
  const panelId = `${id}-panel`;
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const { branches } = divergence;
  const selectedId = selection.branchIdFor(divergence);
  const selected = branches.find((branch) => branch.branchId === selectedId) ?? branches[0]!;
  const selectedIndex = branches.indexOf(selected);

  const choose = (index: number) => {
    const target = branches[(index + branches.length) % branches.length]!;
    selection.select(divergence.divergenceId, target.branchId);
    optionRefs.current[branches.indexOf(target)]?.focus();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const next = event.key === "ArrowRight" || event.key === "ArrowDown" ? index + 1
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? index - 1
        : event.key === "Home" ? 0
          : event.key === "End" ? branches.length - 1
            : null;
    if (next === null) return;
    event.preventDefault();
    choose(next);
  };

  return <section className="divergence" aria-labelledby={noticeId} data-divergence-state={divergence.state}>
    <div className="divergence-notice">
      <p id={noticeId} className="divergence-title">
        This conversation continued separately on {joinDeviceNames(divergence.notice.deviceNames)}.
      </p>
      <p className="divergence-detail">
        {divergence.state === "rejoined" ? "The histories are back together below. Each version is kept." : "Each version is kept."}
      </p>
      <div role="radiogroup" aria-label="Show this version of the conversation" className="divergence-switch">
        {branches.map((branch, index) => {
          const checked = branch === selected;
          return <button
            key={branch.branchId}
            ref={(node) => { optionRefs.current[index] = node; }}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-controls={panelId}
            tabIndex={checked ? 0 : -1}
            className="divergence-option"
            onClick={() => selection.select(divergence.divergenceId, branch.branchId)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            <span>{branch.label}</span>
            <span className="divergence-count">{branch.range.messageCount}</span>
          </button>;
        })}
      </div>
    </div>
    <div id={panelId} role="region" aria-label={`Conversation as continued on ${selected.label}`} className="divergence-branch" data-branch-index={selectedIndex}>
      <TranscriptItems items={selected.items} selection={selection} renderMessage={renderMessage} onAskAgain={onAskAgain} />
    </div>
  </section>;
}
