import { createContext, Fragment, useContext } from "react";
import { Box, Check, CircleAlert, CircleSlash, LoaderCircle, TriangleAlert } from "lucide-react";
import type { ConversationToolPart } from "@assistant/ui";

/** Hermes' tool for handing a message to another agent. */
export const MESSAGE_AGENT_TOOL = "message_agent";

export type AgentStatusTone = "active" | "attention" | "done" | "failed" | "muted";

export interface AgentStatus {
  label: string;
  tone: AgentStatusTone;
}

export function agentStatus(state: string, errorCode?: string | null, awaitingApproval = false): AgentStatus {
  if (awaitingApproval) return { label: "Needs approval", tone: "attention" };
  switch (state) {
    case "queued": return { label: "Queued", tone: "active" };
    case "running": return { label: "Working", tone: "active" };
    case "cancelling": return { label: "Stopping", tone: "active" };
    case "complete": return { label: "Finished", tone: "done" };
    case "error": return { label: "Failed", tone: "failed" };
    case "cancelled": return { label: "Cancelled", tone: "muted" };
    case "interrupted":
      if (errorCode === "worker_resumable") return { label: "Resumable", tone: "attention" };
      if (errorCode === "worker_paused") return { label: "Paused", tone: "attention" };
      if (errorCode === "worker_outcome" || errorCode === "host_restart" || errorCode === "native_human_outcome") {
        return { label: "No final confirmation", tone: "attention" };
      }
      return { label: "Interrupted", tone: "attention" };
    default: return { label: "Waiting", tone: "muted" };
  }
}

/** One recipient of one call, as far as the saved history names it. */
export interface AgentDelivery {
  target?: string;
  profileId?: string;
  deliveryId?: string;
}

export interface AgentRecipient {
  name?: string;
  status?: AgentStatus;
  /** The worker's own thread, when this device can show it. */
  thread?: { id: string; title: string; open(): void };
}

/** Lets the app that shows a transcript name, track and open the workers it messaged. */
export const AgentDirectory = createContext<((delivery: AgentDelivery) => AgentRecipient) | null>(null);

const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;

function parsed(value: string | null | undefined): Record<string, unknown> | undefined {
  if (!value?.startsWith("{")) return undefined;
  try {
    const result: unknown = JSON.parse(value);
    return result && typeof result === "object" ? result as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

const entryOf = (value: unknown) => value && typeof value === "object" ? value as Record<string, unknown> : {};

/**
 * Only the host's marker, Hermes' delivery identities and the call's target are
 * read. Nothing else from the call is ever shown.
 */
export function agentDeliveries(part: Pick<ConversationToolPart, "inputText" | "resultText">): AgentDelivery[] {
  const result = parsed(part.resultText);
  const marker = result?.messageAgent;
  const entries: AgentDelivery[] = Array.isArray(marker) ? marker.flatMap((value: unknown) => {
    const entry = entryOf(value);
    const delivery = { target: text(entry.target), profileId: text(entry.profileId), deliveryId: text(entry.deliveryId) };
    return delivery.target || delivery.profileId ? [delivery] : [];
  }) : [];
  if (entries.length) return entries;
  // A worker's own call is read back from Hermes' history with its raw receipt.
  const receipts = Array.isArray(result?.fan_out) ? result.fan_out : result ? [result] : [];
  const delivered = receipts.flatMap((value: unknown): AgentDelivery[] => {
    const entry = entryOf(value);
    const deliveryId = text(entry.delivery_id);
    return deliveryId ? [{ target: text(entry.to), profileId: text(entry.avatar_profile_id), deliveryId }] : [];
  });
  if (delivered.length) return delivered;
  // A call observed through the Hermes gateway carries its arguments instead.
  return [{ target: text(parsed(part.inputText)?.target) }];
}

/** Hermes refused the message, so nobody received it. */
function refused(call: ConversationToolPart): boolean {
  return typeof parsed(call.resultText)?.error === "string";
}

/** Built-in profiles whose handle does not spell their name. */
const BUILT_IN_NAMES: Record<string, string> = { "assistant-companion": "Avatar", researcher: "Research" };

export function agentName(handle: string | undefined): string {
  const id = handle?.replace(/^@/, "");
  const name = id && (BUILT_IN_NAMES[id] ?? id.replace(/^assistant-/, ""));
  return name ? name[0]!.toUpperCase() + name.slice(1) : "agent";
}

function callStatus(call: ConversationToolPart): AgentStatus | undefined {
  switch (call.toolStatus) {
    case "failed": return { label: "Failed", tone: "failed" };
    case "cancelled": return { label: "Cancelled", tone: "muted" };
    case "approval_required": return { label: "Needs approval", tone: "attention" };
    case "pending":
    case "running": return { label: "Working", tone: "active" };
    // Sent. Only the worker's own record says how the work went.
    case "succeeded": return undefined;
  }
}

function StatusIcon({ status }: { status: AgentStatus }) {
  const Icon = status.tone === "done" ? Check : status.tone === "failed" ? CircleAlert
    : status.tone === "attention" ? TriangleAlert : status.tone === "muted" ? CircleSlash : LoaderCircle;
  return <span title={status.label} data-agent-status={status.tone}
    className={`inline-flex shrink-0 ${status.tone === "failed" ? "text-red" : ""}`}>
    <Icon aria-hidden="true" className={`size-3 ${status.tone === "active" ? "animate-spin motion-reduce:animate-none" : ""}`} />
    <span className="sr-only">{status.label}</span>
  </span>;
}

/** "Messaged ◇ Research and ◇ Builder", centered between the messages around it. */
export function AgentMessageMarker({ calls, touchFriendly = false }: { calls: readonly ConversationToolPart[]; touchFriendly?: boolean }) {
  const directory = useContext(AgentDirectory);
  const recipients = calls.flatMap((call) => agentDeliveries(call).map((delivery, index) => {
    const known = directory?.(delivery) ?? {};
    return {
      key: delivery.deliveryId ?? `${call.toolCallId}:${index}`,
      name: known.name ?? agentName(delivery.profileId ?? delivery.target),
      status: call.toolStatus === "failed" ? callStatus(call)
        : refused(call) ? { label: "Not delivered", tone: "failed" as const } : known.status ?? callStatus(call),
      thread: known.thread,
    };
  }));
  const target = `inline-flex min-w-0 items-center gap-1 rounded-full px-1 ${touchFriendly ? "min-h-11" : ""}`;
  return <div role="group" aria-label="Agent messages" data-agent-marker
    className="flex w-full flex-wrap items-center justify-center gap-x-1 gap-y-0.5 py-0.5 text-center text-xs text-ink-2">
    <span>Messaged</span>
    {recipients.map((recipient, index) => {
      const content = <>
        <Box aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="max-w-[16rem] truncate font-medium text-ink">{recipient.name}</span>
        {recipient.status ? <StatusIcon status={recipient.status} /> : null}
      </>;
      return <Fragment key={recipient.key}>
        {index === 0 ? null : <span>{index === recipients.length - 1 ? "and" : ","}</span>}
        {recipient.thread ? <button type="button" data-worker-thread={recipient.thread.id} onClick={recipient.thread.open}
          title={recipient.thread.title}
          aria-label={`Open ${recipient.name}: ${recipient.thread.title}${recipient.status ? `, ${recipient.status.label}` : ""}`}
          className={`${target} cursor-pointer outline-none transition-colors hover:bg-hover focus-visible:ring-2`}
        >{content}</button> : <span className={target}>{content}</span>}
      </Fragment>;
    })}
  </div>;
}
