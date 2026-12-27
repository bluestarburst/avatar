import type { ConversationPart, ConversationToolPart } from "@assistant/ui";
import { StatusPill } from "../atoms/StatusPill.js";
import ToolChips from "../primitives/ToolChips.js";
import { toolStatusTone, toolStepsForParts } from "./toolPresentation.js";
import { MESSAGE_AGENT_TOOL } from "./AgentMessageMarker.js";
import { SETTINGS_READ_TOOL, settingsCardFromTool } from "./settingsReadCard.js";
import { FILES_FIND_TOOL, filesFromTool, type FilesCard } from "./filesCard.js";
import type { SettingsFormData } from "./parseSettingsForm.js";

// The grouping rules are adapted from pingdotgg/t3code (MIT, Copyright (c)
// 2026 T3 Tools Inc.), apps/web/src/components/chat/MessagesTimeline.logic.ts at
// 3b747f32608de62701739ad7eb41f6f1e6860654: only consecutive tool entries share
// a group, a group is identified by its first call, and its collapsed header
// still names in-flight and failed work.

export type TimelineSegment =
  | { kind: "part"; key: string; part: Exclude<ConversationPart, ConversationToolPart> }
  | { kind: "tools"; key: string; tools: ConversationToolPart[] }
  | { kind: "agents"; key: string; tools: ConversationToolPart[] }
  | { kind: "settings"; key: string; tool: ConversationToolPart; data: SettingsFormData }
  | { kind: "files"; key: string; data: FilesCard };

/** Takes parts already in transcript order and never reorders them. */
export function timelineSegments(parts: readonly ConversationPart[]): TimelineSegment[] {
  const segments: TimelineSegment[] = [];
  for (const part of parts) {
    if (part.kind !== "tool") {
      segments.push({ kind: "part", key: part.partId, part });
      continue;
    }
    // Avatar's own settings read is shown as the card it returned, not as a tool call.
    const card = part.toolId === SETTINGS_READ_TOOL ? settingsCardFromTool(part) : undefined;
    if (card) {
      segments.push({ kind: "settings", key: `settings-${part.toolCallId}`, tool: part, data: card });
      continue;
    }
    const files = part.toolId === FILES_FIND_TOOL ? filesFromTool(part) : undefined;
    if (files) {
      segments.push({ kind: "files", key: `files-${part.toolCallId}`, data: files });
      continue;
    }
    // Messages to other agents read as one line of their own, never as tool output.
    const kind = part.toolId === MESSAGE_AGENT_TOOL ? "agents" : "tools";
    const last = segments.at(-1);
    if (last && last.kind === kind) last.tools.push(part);
    // The call id outlives the streaming-to-committed refresh, and later calls
    // joining the group leave it unchanged, so expansion state survives both.
    else segments.push({ kind, key: `${kind}-${part.toolCallId}`, tools: [part] });
  }
  return segments;
}

const HEADER_STATUSES = [
  ["approval_required", () => "Approval needed"],
  ["failed", (count: number) => `${count} failed`],
  ["running", (count: number) => `${count} running`],
  ["pending", (count: number) => `${count} pending`],
  ["cancelled", (count: number) => `${count} cancelled`],
] as const;

/**
 * One run of adjacent tool calls: collapsed by default, one disclosure per call.
 * `hideTitles` keeps tool names out of the collapsed row for the companion chat.
 */
export function ToolActivity({ tools, streaming, hideTitles, touchFriendly }: {
  tools: readonly ConversationToolPart[];
  streaming: boolean;
  hideTitles: boolean;
  touchFriendly: boolean;
}) {
  const count = `${tools.length} tool ${tools.length === 1 ? "call" : "calls"}`;
  const newestFirst = [...tools].reverse();
  const inFlight = streaming
    ? newestFirst.find((tool) => tool.toolStatus === "approval_required" || tool.toolStatus === "running" || tool.toolStatus === "pending")
    : undefined;
  const focus = inFlight ?? newestFirst.find((tool) => tool.toolStatus === "failed") ?? (tools.length === 1 ? tools[0] : undefined);
  const statuses = HEADER_STATUSES.flatMap(([status, label]) => {
    const matching = tools.filter((tool) => tool.toolStatus === status).length;
    return matching ? [{ status, text: label(matching) }] : [];
  });
  const steps = toolStepsForParts(tools).map((step) => ({
    ...step,
    // Saved images keep their own always-visible control beside the group.
    resultImages: undefined,
    detail: step.detail.length ? step.detail : [{ text: "No details recorded yet." }],
  }));

  return <ToolChips
    live
    unmountClosed
    defaultOpen={false}
    touchFriendly={touchFriendly}
    steps={steps}
    diffs={[]}
    ariaLabel={hideTitles ? "Tool activity" : undefined}
    labels={{ header: hideTitles ? `Tool activity · ${count}` : count }}
    headerMeta={<>
      {!hideTitles && focus ? <span className="min-w-0 max-w-[16rem] truncate text-ink">{focus.title || focus.toolId}</span> : null}
      {statuses.length
        ? statuses.map(({ status, text }) => <StatusPill key={status} tone={toolStatusTone(status)} className="h-5 px-2 text-[11.5px]">{text}</StatusPill>)
        : <StatusPill tone="green" className="h-5 px-2 text-[11.5px]">Completed</StatusPill>}
    </>}
  />;
}
