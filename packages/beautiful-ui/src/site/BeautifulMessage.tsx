import { HoverPopover, type ConversationPart } from "@assistant/ui";
import { Check, CircleAlert, Copy, FileText, LoaderCircle, RotateCcw, Square, Trash2, Volume2, X } from "lucide-react";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Button } from "../atoms/Button.js";
import StreamingText from "../primitives/StreamingText.js";
import LoadingState from "../primitives/LoadingState.js";
import ThinkingState from "../primitives/ThinkingState.js";
import { CollapsibleUserText } from "../primitives/CollapsibleUserText.js";
import { SavedResultImages } from "../primitives/ToolChips.js";
import ContextCards from "../primitives/ContextCards.js";
import CodeBlock from "../primitives/CodeBlock.js";
import { timelineSegments, ToolActivity } from "./ToolActivity.js";
import { AgentMessageMarker, MESSAGE_AGENT_TOOL } from "./AgentMessageMarker.js";
import type { ToolResultImageLoader } from "../primitives/useToolResultImages.js";
import FilterTable from "../primitives/FilterTable.js";
import RecommendationCard, { type RecommendationOption } from "../primitives/RecommendationCard.js";
import RecordsTable from "../primitives/RecordsTable.js";
import DiffTable from "../primitives/DiffTable.js";
import { BeautifulInsights } from "./BeautifulInsights.js";
import { BeautifulFlowchart } from "./BeautifulFlowchart.js";
import { parseUnifiedDiff } from "./parseUnifiedDiff.js";
import { parseFilterTable } from "./parseFilterTable.js";
import { parseRecommendation } from "./parseRecommendation.js";
import { parseInsights } from "./parseInsights.js";
import { parseFlowchart } from "./parseFlowchart.js";
import { parseRecordsTable } from "./parseRecordsTable.js";
import { parseDiffTable } from "./parseDiffTable.js";
import { parseFineTune } from "./parseFineTune.js";
import { parseContextCards } from "./parseContextCards.js";
import { parseSettingsForm } from "./parseSettingsForm.js";
import { parseApprovalPrompt } from "./parseApprovalPrompt.js";
import { BeautifulFineTune } from "./BeautifulFineTune.js";
import { BeautifulSettingsForm } from "./BeautifulSettingsForm.js";
import { FileResults } from "./FileResults.js";
import { BeautifulApprovalSummary } from "./BeautifulApprovalPrompt.js";

export interface BeautifulMessageMetrics {
  tokensPerSecond?: number;
  outputTokens?: number;
  inputTokens?: number;
  durationMs?: number;
}

export interface BeautifulMessageData {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  parts?: readonly ConversationPart[];
  status?: "pending" | "streaming" | "final" | "cancelled" | "error";
  /** Where this reply ran, when a model config resolved. */
  route?: string | null;
  /** Display name of the computer that executed this reply. */
  executorDeviceName?: string | null;
  /** Per-turn token speed and timing from Hermes. */
  metrics?: BeautifulMessageMetrics | null;
  /** The reply to this prompt failed with nothing to show, so the prompt carries its error. */
  failure?: MessageFailure;
}

export interface MessageFailure {
  /** The failed reply. */
  messageId: string;
  text: string;
}

/** What went wrong with a reply, when something did. */
export function replyFailure(message: Pick<BeautifulMessageData, "id" | "role" | "status" | "parts">): MessageFailure | undefined {
  if (message.role !== "assistant") return undefined;
  const errors = (message.parts ?? []).flatMap((part) => part.kind === "error" ? [part.message] : []);
  if (!errors.length && message.status !== "error") return undefined;
  return { messageId: message.id, text: errors.join("\n") || "The assistant could not complete this response." };
}

/** Speed and route of the newest reply that recorded either, for one line beside the composer. */
export function latestReplyDiagnostics(messages: readonly BeautifulMessageData[]) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const diagnostics = formatMessageDiagnostics(messages[index]!);
    if (diagnostics) return diagnostics;
  }
  return undefined;
}

function formatMessageDiagnostics(message: BeautifulMessageData): {
  speed?: string;
  speedTitle?: string;
  routeText?: string;
} | null {
  if (message.role !== "assistant") return null;
  const metrics = message.metrics;
  const speed = typeof metrics?.tokensPerSecond === "number"
    && Number.isFinite(metrics.tokensPerSecond)
    && metrics.tokensPerSecond > 0
    ? `${metrics.tokensPerSecond.toFixed(1)} tok/s`
    : undefined;
  const titleParts: string[] = [];
  if (typeof metrics?.outputTokens === "number" && Number.isFinite(metrics.outputTokens) && metrics.outputTokens >= 0) {
    titleParts.push(`${Math.floor(metrics.outputTokens)} tokens`);
  }
  if (typeof metrics?.durationMs === "number" && Number.isFinite(metrics.durationMs) && metrics.durationMs > 0) {
    titleParts.push(`${(metrics.durationMs / 1000).toFixed(1)}s`);
  }
  const speedTitle = titleParts.length > 0 ? titleParts.join(" · ") : undefined;
  const route = message.route?.trim() || "";
  const host = message.executorDeviceName?.trim() || "";
  let routeText: string | undefined;
  if (route && host) {
    routeText = route === host || route.startsWith(`${host} · `) ? route : `${host} · ${route}`;
  } else if (route) {
    routeText = route;
  } else if (host) {
    routeText = host;
  }
  if (!speed && !routeText) return null;
  return { speed, speedTitle, routeText };
}

function BeautifulText({ text, status, onRecommendationDraft, touchFriendly }: {
  text: string;
  status: ConversationPart["status"];
  onRecommendationDraft?: (draft: string) => void | Promise<void>;
  touchFriendly?: boolean;

}) {
  const settled = status === "final" || status === "error" || status === "cancelled";
  if (!settled || !text.includes("```")) return <StreamingText liveText={text} liveStatus={status} />;
  const fence = /```([^\n]*)\n([\s\S]*?)```/g;
  const pieces: React.ReactNode[] = [];
  let position = 0;
  for (const match of text.matchAll(fence)) {
    const index = match.index;
    if (index > position) pieces.push(<StreamingText key={`text-${position}`} liveText={text.slice(position, index)} />);
    const language = match[1]?.trim() || "Code";
    const code = match[2] ?? "";
    const diffs = /^(diff|patch|udiff)$/i.test(language) ? parseUnifiedDiff(code) : null;
    const filterTable = language === "assistant-filter-table" ? parseFilterTable(code) : null;
    const recommendation = language === "assistant-recommendation" ? parseRecommendation(code) : null;
    const insights = language === "assistant-insights" ? parseInsights(code) : null;
    const flowchart = language === "assistant-flowchart" ? parseFlowchart(code) : null;
    const recordsTable = language === "assistant-records-table" ? parseRecordsTable(code) : null;
    const diffTable = language === "assistant-diff-table" ? parseDiffTable(code) : null;
    const fineTune = language === "assistant-fine-tune" ? parseFineTune(code) : null;
    const contextCards = language === "assistant-context-cards" ? parseContextCards(code) : null;
    const settingsForm = language === "assistant-settings-form" ? parseSettingsForm(code) : null;
    const approvalPrompt = language === "assistant-approval" ? parseApprovalPrompt(code) : null;
    if (recommendation) {
      const options: RecommendationOption[] = recommendation.options.map((option, optionIndex) => ({
        key: `option-${optionIndex}`,
        body: option.detail,
        short: option.title,
        signal: 0,
        tone: "var(--ink-3)",
        label: option.title,
        cta: "Add to draft",
        ctaVariant: "accent",
      }));
      pieces.push(<RecommendationCard
        key={`recommendation-${index}`}
        options={options}
        labels={{ title: recommendation.title, accepted: "Added to draft" }}
        showSignal={false}
        readOnly={!onRecommendationDraft}
        onAccept={onRecommendationDraft ? (option) => {
          const selected = recommendation.options[Number(option.key.slice("option-".length))];
          if (selected) return onRecommendationDraft(selected.draft);
        } : undefined}
      />);
    } else if (recordsTable) {
      pieces.push(<RecordsTable key={`records-${index}`} dataset={recordsTable} />);
    } else if (diffTable) {
      pieces.push(<DiffTable key={`diff-table-${index}`} dataset={diffTable} />);
    } else if (contextCards) {
      pieces.push(<ContextCards
        key={`context-${index}`}
        chunks={contextCards.chunks.map((chunk) => ({
          title: chunk.title,
          chars: `${chunk.excerpt.length} characters`,
          body: chunk.excerpt,
          source: chunk.source,
          badge: { file: "FILE", web: "WEB", code: "CODE", data: "DATA" }[chunk.kind],
          tone: { file: "bg-accent", web: "bg-green", code: "bg-red", data: "bg-accent" }[chunk.kind],
          href: chunk.url,
        }))}
        labels={{ header: contextCards.title, count: String(contextCards.chunks.length) }}
      />);
    } else if (fineTune) {
      pieces.push(<BeautifulFineTune key={`fine-tune-${index}-${code}`} data={fineTune} onDraft={onRecommendationDraft} touchFriendly={touchFriendly} />);
    } else if (settingsForm) {
      pieces.push(<BeautifulSettingsForm key={`settings-form-${index}-${code}`} data={settingsForm} onDraft={onRecommendationDraft} touchFriendly={touchFriendly} />);
    } else if (approvalPrompt) {
      pieces.push(<BeautifulApprovalSummary key={`approval-prompt-${index}`} data={approvalPrompt} />);
    } else if (flowchart) {
      pieces.push(<BeautifulFlowchart key={`flowchart-${index}`} data={flowchart} />);
    } else if (insights) {
      pieces.push(<BeautifulInsights key={`insights-${index}`} data={insights} />);
    } else if (filterTable) {
      pieces.push(<FilterTable key={`table-${index}`} rows={filterTable.rows} labels={filterTable.labels} />);
    } else if (diffs) {
      pieces.push(...diffs.map((diff, fileIndex) =>
        <CodeBlock key={`diff-${index}-${fileIndex}`} variant="Diff" filename={diff.filename} diff={diff.rows} lines={[]} code={code} />));
    } else {
      pieces.push(<CodeBlock key={`code-${index}`} filename={language} lines={code.replace(/\n$/, "").split("\n")} code={code} />);
    }
    position = index + match[0].length;
  }
  if (position === 0) return <StreamingText liveText={text} liveStatus={status} />;
  if (position < text.length) pieces.push(<StreamingText key={`text-${position}`} liveText={text.slice(position)} />);
  return <div className="flex w-full flex-col gap-3">{pieces}</div>;
}

function ConversationImage({ part, load, resultVersion }: { resultVersion?: string; part: Extract<ConversationPart, { kind: "tool" }>; load?: ToolResultImageLoader }) {
  const [open, setOpen] = useState(false);
  return <div className="w-full text-sm text-ink-2">
    <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)} className="min-h-11 cursor-pointer rounded-control px-2 py-2 text-left hover:bg-hover focus-visible:outline focus-visible:outline-2">{open ? "Hide captured image" : "View captured image"}</button>
    {open ? <SavedResultImages key={resultVersion} references={part.resultImages ?? []} load={load} label="Avatar" /> : null}
  </div>;
}

type ReportReference = NonNullable<Extract<ConversationPart, { kind: "tool" }>["resultReports"]>[number];

type ReportLoader = (report: ReportReference) => Promise<string>;

function ReportCard({ report, load, open }: { report: ReportReference; load?: ReportLoader; open?: (report: ReportReference) => Promise<void> }) {
  const [markdown, setMarkdown] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!load) return;
    let active = true;
    void load(report).then(
      text => { if (active) setMarkdown(text); },
      () => { if (active) setMarkdown(null); },
    );
    return () => { active = false; };
  }, [load, report.assetId, report.byteLength, report.title]);

  async function activate() {
    if (!open || busy) return;
    setBusy(true);
    setError("");
    try { await open(report); }
    catch { setError("Could not open this report in the default Markdown app."); }
    finally { setBusy(false); }
  }
  const available = load ? markdown !== null : Boolean(open);
  return <div data-markdown-report={report.title} className="rounded-lg border border-line p-3">
    <div className="flex flex-wrap items-center gap-2">
      <FileText size={16} aria-hidden="true" />
      <span className="min-w-0 break-all">{report.title}</span>
      {load && available ? <Button type="button" variant="secondary" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>{expanded ? "Hide preview" : "Preview"}</Button> : null}
      {available && open ? <Button type="button" variant="secondary" disabled={busy}
        onClick={() => void activate()}>Open</Button> : null}
    </div>
    {expanded && markdown !== null ? <StreamingText liveText={markdown} fill /> : null}
    {error ? <p role="alert" className="text-sm text-ink-2">{error}</p> : null}
  </div>;
}

export function ReportLinks({ reports, load, open }: { reports: readonly ReportReference[]; load?: ReportLoader; open?: (report: ReportReference) => Promise<void> }) {
  return <div className="flex flex-col gap-2">
    {reports.map(report => <ReportCard key={report.assetId} report={report} load={load} open={open} />)}
  </div>;
}

/** A failed message is marked by one icon; the reason and Regenerate are behind it. */
function FailureMark({ failure, onRegenerate, touchFriendly }: {
  failure: MessageFailure;
  onRegenerate?: () => void | Promise<void>;
  touchFriendly: boolean;
}) {
  return <HoverPopover label="Message failed" triggerClassName={`message-failure text-red ${touchFriendly ? "size-11" : "size-8"} -mx-2`}
    trigger={<CircleAlert size={16} aria-hidden="true" />}>
    {(close) => <div className="flex flex-col items-start gap-2">
      <p className="whitespace-pre-line">{failure.text}</p>
      {onRegenerate ? <Button variant="secondary" size={touchFriendly ? "md" : "sm"} type="button"
        onClick={() => { close(); void onRegenerate(); }}><RotateCcw size={14} aria-hidden="true" />Regenerate</Button> : null}
    </div>}
  </HoverPopover>;
}

export function BeautifulMessage({ message, pending, speaking, speechPreparing = false, onSpeak, onStopSpeaking, onRetry, onDelete, onRecommendationDraft, loadToolResultImage, loadReport, onOpenReport, touchFriendly = false, conversational = false, showThinking = !conversational, showSpeechAction = true, showDiagnostics = false, foldLongUserText = false, actionsWhenSettled = false }: {
  message: BeautifulMessageData;
  pending: boolean;
  speaking: boolean;
  speechPreparing?: boolean;
  onSpeak(text: string): void;
  onStopSpeaking(): void;
  /** Ask again in place of this failed exchange. */
  onRetry?: () => void | Promise<void>;
  /** Remove this message from the conversation on every device, after a confirm. */
  onDelete?: () => void | Promise<void>;
  onRecommendationDraft?: (draft: string) => void | Promise<void>;
  loadToolResultImage?: ToolResultImageLoader;
  loadReport?: ReportLoader;
  onOpenReport?: (report: ReportReference) => Promise<void>;
  touchFriendly?: boolean;
  conversational?: boolean;
  showThinking?: boolean;
  showSpeechAction?: boolean;
  showDiagnostics?: boolean;
  /** Show the user's text verbatim, folding a very long message. */
  foldLongUserText?: boolean;
  /** Offer copy and speak only once the reply has settled. */
  actionsWhenSettled?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const parts = [...(message.parts ?? [])].sort((a, b) => a.ordinal - b.ordinal);
  const text = parts.filter((part) => part.kind === "text").map((part) => part.text).join("\n\n") || message.text;
  const hasText = parts.some((part) => part.kind === "text");
  const isUser = message.role === "user";
  const terminalStatus = message.status === "final"
    || message.status === "error" || message.status === "cancelled"
    ? message.status : undefined;
  const tools = parts.filter((part): part is Extract<ConversationPart, { kind: "tool" }> => part.kind === "tool");
  // A message to another agent shows its own status on its marker.
  const activeTools = message.status === "streaming"
    ? tools.filter((tool) => tool.toolId !== MESSAGE_AGENT_TOOL).filter((tool) => tool.toolStatus === "pending" || tool.toolStatus === "running" || tool.toolStatus === "approval_required")
    : [];
  const reasoning = showThinking
    ? parts.filter((part): part is Extract<ConversationPart, { kind: "reasoning" }> => part.kind === "reasoning" && Boolean(part.text))
    : [];
  const segments = timelineSegments(parts.filter(part => part.kind !== "reasoning"));
  // Beside plain words the actions sit right after them. Anything richer lays itself out over the full column.
  const plain = segments.every((segment) => segment.kind === "part" && segment.part.kind === "text") && !/```|^\s*\||!\[/m.test(text);
  const diagnostics = showDiagnostics && !isUser ? formatMessageDiagnostics(message) : null;
  const failure = message.failure ?? replyFailure(message);
  const failureMark = failure ? <FailureMark failure={failure} onRegenerate={onRetry} touchFriendly={touchFriendly} /> : null;
  const showActions = !actionsWhenSettled || (!pending && message.status !== "streaming" && message.status !== "pending");
  const canAct = showActions && !pending;
  const canSpeak = canAct && Boolean(text) && message.role === "assistant" && showSpeechAction;
  const articleRef = useRef<HTMLElement>(null);
  // Without a pointer to hover with, a tap on the message shows its actions and a tap elsewhere puts them away.
  const [tapped, setTapped] = useState(false);
  useEffect(() => {
    if (!tapped) return;
    const away = (event: PointerEvent) => {
      if (event.target instanceof Node && articleRef.current?.contains(event.target)) return;
      setTapped(false);
      setConfirmDelete(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [tapped]);
  const tap = (event: MouseEvent) => {
    if (event.target instanceof Element && event.target.closest("a, button, input, textarea, select, summary, [role=button]")) return;
    if (window.getSelection()?.toString()) return;
    setTapped((shown) => !shown);
  };

  async function copy() {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }

  const actionClassName = `${touchFriendly ? "size-11" : "size-7"} p-0 rounded-control text-ink-3 hover:text-ink`;
  const revealed = confirmDelete || speaking || tapped;
  // A row with nothing to read, such as a marker, keeps its place in the middle.
  const floating = touchFriendly || !text;
  const actions = canAct && (text || onDelete) ? <div role="group" aria-label="Message actions"
    className={`message-actions flex shrink-0 items-center transition-opacity focus-within:opacity-100 ${floating ? `absolute top-1/2 z-10 -translate-y-1/2 ${isUser ? "left-0" : "right-0"}` : isUser ? "" : "min-w-[84px]"} ${touchFriendly
      ? `rounded-full bg-surface shadow-overlay ${revealed ? "" : "pointer-events-none opacity-0"}`
      : `group-hover/message:opacity-100 [@media(hover:none)]:opacity-100 ${revealed ? "" : "opacity-0"}`}`}>
    {confirmDelete && onDelete ? <>
      <Button variant="quiet" type="button" onClick={() => { setConfirmDelete(false); void onDelete(); }} aria-label="Confirm delete message" className={`${touchFriendly ? "h-11 px-3" : "h-7 px-2"} text-[12px] text-red`}>Delete</Button>
      <Button variant="quiet" type="button" onClick={() => setConfirmDelete(false)} aria-label="Keep message" className={actionClassName}><X size={14} /></Button>
    </> : <>
      {text ? <Button variant="quiet" type="button" onClick={() => void copy()} aria-label={copied ? "Copied" : message.role === "assistant" ? "Copy response" : "Copy message"} className={actionClassName}>{copied ? <Check size={14} /> : <Copy size={14} />}</Button> : null}
      {canSpeak ? <Button variant="quiet" type="button" onClick={() => speaking ? onStopSpeaking() : onSpeak(text)} aria-label={speaking ? speechPreparing ? "Cancel speech preparation" : "Stop speech playback" : "Read message aloud"} className={actionClassName}>{speechPreparing && speaking ? <LoaderCircle size={14} className="animate-spin motion-reduce:animate-none" /> : speaking ? <Square size={14} /> : <Volume2 size={14} />}</Button> : null}
      {onDelete ? <Button variant="quiet" type="button" onClick={() => setConfirmDelete(true)} aria-label="Delete message" className={actionClassName}><Trash2 size={14} /></Button> : null}
    </>}
  </div> : null;

  return (
    <article ref={articleRef} onClick={touchFriendly && actions ? tap : undefined}
      className={`beautiful-message group/message mx-auto flex w-full max-w-[720px] flex-col px-4 sm:px-6 ${isUser ? "items-end pb-1 pt-4" : "items-start py-1"}`} aria-label={`${message.role} message`} data-route={!isUser && message.role === "assistant" && message.route ? message.route : undefined}>
      {/* A prompt rests on the right edge, so its actions are on its other side. */}
      <div className={`relative flex w-full items-center gap-1 ${isUser ? "justify-end" : ""}`}>{isUser ? actions : null}<div className={`flex min-w-0 flex-col gap-3 ${isUser ? "max-w-[85%] items-end" : `items-start ${plain ? "" : "flex-1"}`}`}>
        {reasoning.map(part => <ThinkingState key={part.partId} live={{ text: part.text, status: terminalStatus ?? part.status }} />)}
        {pending && !terminalStatus && !text && !(conversational && activeTools.length > 0) && reasoning.length === 0
          ? <LoadingState label={showThinking ? "Thinking" : "Responding"} variant="Dots" /> : null}
        {conversational && activeTools.length > 0 ? <p role="status" className="text-sm text-ink-2">{activeTools.some(tool => tool.toolStatus === "approval_required") ? "Your approval is needed." : "Working on your request…"}</p> : null}
        {segments.map((segment) => {
          if (segment.kind === "settings") return <div key={segment.key} className="w-full"><BeautifulSettingsForm data={segment.data} touchFriendly={touchFriendly} /></div>;
          if (segment.kind === "files") return <FileResults key={segment.key} data={segment.data} touchFriendly={touchFriendly} />;
          if (segment.kind === "agents") return <AgentMessageMarker key={segment.key} calls={segment.tools} touchFriendly={touchFriendly} />;
          if (segment.kind === "tools") return <div key={segment.key} className="flex w-full flex-col gap-2">
            <ToolActivity tools={segment.tools} streaming={message.status === "streaming"} hideTitles={conversational} touchFriendly={touchFriendly} />
            {segment.tools.map((tool) => tool.resultReports?.length ? <ReportLinks key={tool.toolCallId} reports={tool.resultReports} load={loadReport} open={onOpenReport} /> : null)}
            {segment.tools.map((tool) => tool.resultImages?.length ? <ConversationImage key={tool.toolCallId} part={tool} load={loadToolResultImage} resultVersion={message.status} /> : null)}
          </div>;
          const { part } = segment;
          if (part.kind === "text") return <div key={part.partId} className={isUser ? "rounded-card bg-field px-3.5 py-2 text-ink shadow-hairline" : "flex w-full flex-col gap-3 text-ink"}>
            {isUser && foldLongUserText ? <CollapsibleUserText text={part.text} />
              : <BeautifulText text={part.text} status={terminalStatus ?? part.status} onRecommendationDraft={message.role === "assistant" ? onRecommendationDraft : undefined} touchFriendly={touchFriendly} />}
            {part.resultReports?.length ? <ReportLinks reports={part.resultReports} load={loadReport} open={onOpenReport} /> : null}
          </div>;
          if (part.kind === "source") {
            const href = safeHttpUrl(part.url);
            return <div key={part.partId} className="w-full"><ContextCards chunks={[{ title: part.title, chars: part.snippet ? `${part.snippet.length} characters` : "Source", body: part.snippet ?? part.title, source: href ? new URL(href).hostname : part.title, badge: "SRC", tone: "bg-accent", href }]} labels={{ header: "Source context", count: "1" }} /></div>;
          }
          if (part.kind === "status") return <p key={part.partId} className="text-[12px] text-ink-2">{part.statusLabel}</p>;
          return null;
        })}
        {!hasText && text ? <div className={isUser ? "rounded-card bg-field px-3.5 py-2 text-ink shadow-hairline" : "w-full text-ink"}>{isUser && foldLongUserText ? <CollapsibleUserText text={text} />
          : <BeautifulText text={text} status={message.status ?? (pending ? "streaming" : "final")} onRecommendationDraft={message.role === "assistant" ? onRecommendationDraft : undefined} touchFriendly={touchFriendly} />}</div> : null}
      </div>{failureMark}{isUser ? null : actions}</div>
      {diagnostics ? <div data-slot="message-diagnostics" className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] leading-4 text-ink-2">
        {diagnostics.speed ? <span title={diagnostics.speedTitle}>{diagnostics.speed}</span> : null}
        {diagnostics.speed && diagnostics.routeText ? <span aria-hidden="true">·</span> : null}
        {diagnostics.routeText ? <span className="break-all">{diagnostics.routeText}</span> : null}
      </div> : null}
    </article>
  );
}

function safeHttpUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}
