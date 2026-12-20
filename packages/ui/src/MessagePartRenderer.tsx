import * as React from "react";
import {
  Check,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  Clipboard,
  ExternalLink,
  LoaderCircle,
  RotateCcw,
  ShieldQuestion,
  Wrench,
} from "lucide-react";
import ReactMarkdown, { type Components, type UrlTransform } from "react-markdown";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import {
  Badge,
  Bubble,
  Button,
  Reasoning,
  ResponseActions,
  Sources,
  ToolCard,
} from "./components.js";
import { cn } from "./lib/utils.js";

export type ConversationPartStatus =
  | "pending"
  | "streaming"
  | "final"
  | "cancelled"
  | "error";

type ConversationPartBase = {
  partId: string;
  messageId: string;
  ordinal: number;
  status: ConversationPartStatus;
};

export type ConversationTextPart = ConversationPartBase & {
  kind: "text";
  text: string;
  resultReports?: MarkdownReport[];
};

export type ConversationReasoningPart = ConversationPartBase & {
  kind: "reasoning";
  text: string;
  collapsed: boolean;
};

export interface ToolResultImage {
  assetId: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  byteLength: number;
}

export interface MarkdownReport { assetId: string; byteLength: number; title: string }

export type ConversationToolPart = ConversationPartBase & {
  kind: "tool";
  toolCallId: string;
  toolId: string;
  title: string;
  toolStatus:
    | "pending"
    | "running"
    | "approval_required"
    | "succeeded"
    | "failed"
    | "cancelled";
  summary: string | null;
  inputText?: string | null;
  resultText?: string | null;
  resultImages?: ToolResultImage[];
  resultReports?: MarkdownReport[];
  providerId: string | null;
  fabricAuditId: string | null;
};

export type ConversationSourcePart = ConversationPartBase & {
  kind: "source";
  sourceId: string;
  title: string;
  url: string;
  snippet: string | null;
};

export type ConversationStatusPart = ConversationPartBase & {
  kind: "status";
  statusLabel: string;
};

export type ConversationErrorPart = ConversationPartBase & {
  kind: "error";
  code: string;
  message: string;
  retryable: boolean;
};

/**
 * Presentation contract for the host-authoritative normalized conversation
 * parts. This is intentionally structural so @assistant/ui remains independent
 * of the transport and repository packages.
 */
export type ConversationPart =
  | ConversationTextPart
  | ConversationReasoningPart
  | ConversationToolPart
  | ConversationSourcePart
  | ConversationStatusPart
  | ConversationErrorPart;

export type MessagePartRendererProps = {
  parts?: readonly ConversationPart[];
  fallbackText?: string;
  bubbleClassName?: string;
  pending?: boolean;
  showCopyAction?: boolean;
  onCopy?: (text: string) => void | Promise<void>;
  onRetry?: () => void | Promise<void>;
  extraActions?: React.ReactNode;
  className?: string;
};

const markdownSanitizeSchema = {
  ...defaultSchema,
  protocols: {
    ...defaultSchema.protocols,
    href: ["http", "https"],
    src: [],
  },
};

const safeMarkdownUrl: UrlTransform = (value) => safeHttpUrl(value) ?? "";

/**
 * Renders canonical, normalized message parts without owning transport,
 * streaming, retry scheduling, or agent runtime behavior. Its presentation
 * patterns are adapted from Vercel AI Elements under Apache-2.0; see
 * docs/ui-component-provenance.md.
 */
export function MessagePartRenderer({
  parts = [],
  fallbackText = "",
  bubbleClassName,
  pending = false,
  showCopyAction = true,
  onCopy,
  onRetry,
  extraActions,
  className,
}: MessagePartRendererProps) {
  const [actionStatus, setActionStatus] = React.useState("");
  const orderedParts = React.useMemo(
    () => parts
      .map((part, index) => ({ part, index }))
      .sort((left, right) =>
        left.part.ordinal - right.part.ordinal || left.index - right.index)
      .map(({ part }) => part),
    [parts],
  );
  const hasTextPart = orderedParts.some((part) => part.kind === "text");
  const visibleParts = hasTextPart || !fallbackText
    ? orderedParts
    : [
        ...orderedParts,
        {
          kind: "text" as const,
          partId: "fallback-text",
          messageId: orderedParts[0]?.messageId ?? "fallback-message",
          ordinal: Number.MAX_SAFE_INTEGER,
          status: pending ? "streaming" as const : "final" as const,
          text: fallbackText,
        },
      ];
  const copyText = showCopyAction ? extractCopyText(visibleParts) : "";
  const retryableError = visibleParts.some(
    (part) => part.kind === "error" && part.retryable,
  );
  const showActions = Boolean(copyText || onRetry || extraActions);

  const copyResponse = React.useCallback(async () => {
    if (!copyText) return;
    try {
      if (onCopy) {
        await onCopy(copyText);
      } else {
        await writeClipboardText(copyText);
      }
      setActionStatus("Copied response.");
    } catch {
      setActionStatus("Could not copy response.");
    }
  }, [copyText, onCopy]);

  const retryResponse = React.useCallback(async () => {
    if (!onRetry) return;
    try {
      await onRetry();
      setActionStatus("Retry requested.");
    } catch {
      setActionStatus("Could not retry response.");
    }
  }, [onRetry]);

  return (
    <div className={cn("flex w-full max-w-[min(46rem,92%)] flex-col gap-2", className)}>
      {visibleParts.map((part) => (
        <ConversationPartBlock
          key={part.partId}
          part={part}
          bubbleClassName={bubbleClassName}
          onRetry={part.kind === "error" && part.retryable ? retryResponse : undefined}
        />
      ))}
      {visibleParts.length === 0 && pending ? (
        <Bubble className={bubbleClassName}>
          <span className="motion-safe:animate-pulse text-muted-foreground">
            Thinking…
          </span>
        </Bubble>
      ) : null}
      {showActions ? (
        <ResponseActions aria-label="Response actions">
          {copyText ? (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label={actionStatus === "Copied response."
                ? "Response copied"
                : "Copy response"}
              onClick={() => void copyResponse()}
            >
              {actionStatus === "Copied response."
                ? <Check className="size-3.5" />
                : <Clipboard className="size-3.5" />}
            </Button>
          ) : null}
          {onRetry && !retryableError ? (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label="Retry response"
              onClick={() => void retryResponse()}
            >
              <RotateCcw className="size-3.5" />
            </Button>
          ) : null}
          {extraActions}
        </ResponseActions>
      ) : null}
      <span className="sr-only" role="status" aria-live="polite">
        {actionStatus}
      </span>
    </div>
  );
}

function ConversationPartBlock({
  part,
  bubbleClassName,
  onRetry,
}: {
  part: ConversationPart;
  bubbleClassName?: string;
  onRetry?: () => void | Promise<void>;
}) {
  switch (part.kind) {
    case "text":
      return (
        <Bubble
          className={cn("whitespace-normal break-words", bubbleClassName)}
          data-part-kind="text"
          data-part-status={part.status}
        >
          <SafeMarkdown value={part.text} />
        </Bubble>
      );
    case "reasoning":
      return (
        <Reasoning
          open={!part.collapsed}
          data-part-kind="reasoning"
          data-part-status={part.status}
        >
          <SafeMarkdown value={part.text} muted />
        </Reasoning>
      );
    case "tool":
      return <ToolPartCard part={part} />;
    case "source":
      return <SourcePart part={part} />;
    case "status":
      return (
        <div
          className="flex min-h-11 items-center gap-2 rounded-xl bg-secondary/60 px-3 text-sm text-muted-foreground"
          role="status"
          data-part-kind="status"
          data-part-status={part.status}
        >
          {part.status === "streaming" || part.status === "pending"
            ? <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
            : part.status === "error"
              ? <CircleAlert className="size-4 text-destructive" aria-hidden="true" />
              : <CircleCheck className="size-4" aria-hidden="true" />}
          <span>{part.statusLabel}</span>
        </div>
      );
    case "error":
      return (
        <section
          className="rounded-xl bg-destructive/10 p-3 text-sm text-destructive"
          role="alert"
          data-part-kind="error"
          data-part-status={part.status}
        >
          <div className="flex gap-2">
            <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="font-medium">The assistant could not finish this response.</p>
              <p className="mt-1 break-words text-foreground">{part.message}</p>
              <p className="mt-1 text-xs opacity-80">Error code: {part.code}</p>
            </div>
          </div>
          {part.retryable && onRetry ? (
            <Button
              type="button"
              variant="outline"
              className="mt-3"
              onClick={() => void onRetry()}
            >
              <RotateCcw className="size-4" />
              Retry response
            </Button>
          ) : null}
        </section>
      );
  }
}

function ToolPartCard({ part }: { part: ConversationToolPart }) {
  const presentation = toolStatusPresentation[part.toolStatus];
  const Icon = presentation.icon;
  return (
    <ToolCard
      aria-label={`Tool: ${part.title}`}
      data-part-kind="tool"
      data-part-status={part.status}
    >
      <header className="flex min-h-11 items-center gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-secondary">
          <Wrench className="size-4" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-semibold">{part.title}</h3>
          <p className="truncate text-xs text-muted-foreground">{part.toolId}</p>
        </div>
        <Badge className={presentation.className}>
          <Icon
            className={cn(
              "mr-1 size-3.5",
              (part.toolStatus === "pending" || part.toolStatus === "running")
                && "motion-safe:animate-spin",
            )}
            aria-hidden="true"
          />
          {presentation.label}
        </Badge>
      </header>
      {part.summary ? (
        <p className="mt-2 whitespace-pre-wrap break-words text-sm text-muted-foreground">
          {part.summary}
        </p>
      ) : null}
      {part.providerId || part.fabricAuditId ? (
        <dl className="mt-3 grid gap-1 pt-1 text-xs text-muted-foreground">
          {part.providerId ? (
            <div className="flex gap-2">
              <dt className="font-medium">Provider</dt>
              <dd className="min-w-0 break-all">{part.providerId}</dd>
            </div>
          ) : null}
          {part.fabricAuditId ? (
            <div className="flex gap-2">
              <dt className="font-medium">Audit</dt>
              <dd className="min-w-0 break-all">{part.fabricAuditId}</dd>
            </div>
          ) : null}
        </dl>
      ) : null}
    </ToolCard>
  );
}

const toolStatusPresentation: Record<
  ConversationToolPart["toolStatus"],
  { label: string; icon: typeof CircleDashed; className: string }
> = {
  pending: {
    label: "Pending",
    icon: CircleDashed,
    className: "bg-secondary text-muted-foreground",
  },
  running: {
    label: "Running",
    icon: LoaderCircle,
    className: "bg-primary/12 text-foreground",
  },
  approval_required: {
    label: "Approval needed",
    icon: ShieldQuestion,
    className: "bg-amber-500/12 text-amber-700 dark:text-amber-300",
  },
  succeeded: {
    label: "Complete",
    icon: CircleCheck,
    className: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
  },
  failed: {
    label: "Failed",
    icon: CircleX,
    className: "bg-destructive/12 text-destructive",
  },
  cancelled: {
    label: "Cancelled",
    icon: CircleX,
    className: "bg-secondary text-muted-foreground",
  },
};

function SourcePart({ part }: { part: ConversationSourcePart }) {
  const href = safeHttpUrl(part.url);
  return (
    <Sources data-part-kind="source" data-part-status={part.status}>
      {href ? (
        <a
          className="flex min-h-11 w-full items-center gap-3 rounded-xl bg-secondary/70 px-3 py-2 text-left transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          href={href}
          target="_blank"
          rel="noreferrer noopener"
        >
          <ExternalLink className="size-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            <strong className="block truncate text-sm text-foreground">{part.title}</strong>
            {part.snippet ? (
              <span className="mt-0.5 line-clamp-2 block text-xs">{part.snippet}</span>
            ) : null}
            <span className="mt-0.5 block truncate">{new URL(href).hostname}</span>
          </span>
        </a>
      ) : (
        <div
          className="flex min-h-11 w-full items-center gap-3 rounded-xl bg-secondary px-3 py-2"
          role="note"
        >
          <CircleAlert className="size-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0">
            <strong className="block truncate text-sm text-foreground">{part.title}</strong>
            <span>Unsafe source URL was not opened.</span>
          </span>
        </div>
      )}
    </Sources>
  );
}

export function SafeMarkdown({ value, muted = false, className }: { value: string; muted?: boolean; className?: string }) {
  return (
    <div
      className={cn(
        "min-w-0 max-w-full space-y-3 text-sm leading-6",
        "[&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground",
        "[&_h1]:text-lg [&_h1]:font-semibold [&_h2]:text-base [&_h2]:font-semibold [&_h3]:font-semibold",
        "[&_hr]:border-border [&_li]:my-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5",
        "[&_table]:min-w-full [&_table]:border-collapse [&_td]:border [&_td]:p-2 [&_th]:border [&_th]:bg-secondary [&_th]:p-2 [&_th]:text-left",
        muted && "text-muted-foreground",
        className,
      )}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypeSanitize, markdownSanitizeSchema]]}
        skipHtml
        urlTransform={safeMarkdownUrl}
        components={markdownComponents}
      >
        {value}
      </ReactMarkdown>
    </div>
  );
}

const markdownComponents: Components = {
  a({ href, children, node: _node, ...props }) {
    const safeHref = safeHttpUrl(href);
    if (!safeHref) return <span>{children}</span>;
    return (
      <a
        {...props}
        href={safeHref}
        target="_blank"
        rel="noreferrer noopener"
        className="font-medium underline decoration-current/40 underline-offset-4 hover:decoration-current focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {children}
      </a>
    );
  },
  code({ className, children, node: _node, ...props }) {
    const language = safeCodeLanguage(className);
    return (
      <code
        {...props}
        className={cn(
          "rounded-md bg-secondary px-1.5 py-0.5 font-mono text-[0.85em]",
          // Inline code such as a long file path wraps instead of widening the transcript.
          language ? "block min-w-max bg-transparent p-0 text-xs leading-5" : "[overflow-wrap:anywhere]",
        )}
        data-language={language}
        aria-label={language ? `${codeLanguageLabel(language)} code` : undefined}
      >
        {children}
      </code>
    );
  },
  pre({ children, node: _node, ...props }) {
    return (
      <pre
        {...props}
        className="max-w-full overflow-x-auto rounded-xl bg-secondary/80 p-3 text-foreground"
        tabIndex={0}
      >
        {children}
      </pre>
    );
  },
  table({ children, node: _node, ...props }) {
    // A wide table scrolls inside the text column instead of widening it.
    return (
      <div className="max-w-full overflow-x-auto" tabIndex={0} role="region" aria-label="Table, scroll horizontally">
        <table {...props}>{children}</table>
      </div>
    );
  },
  img({ alt }) {
    return (
      <span className="rounded-md bg-secondary px-2 py-1 text-xs text-muted-foreground">
        Image omitted{alt ? `: ${alt}` : ""}
      </span>
    );
  },
  input({ checked, node: _node, ...props }) {
    return (
      <input
        {...props}
        type="checkbox"
        checked={Boolean(checked)}
        disabled
        aria-label={checked ? "Completed task" : "Incomplete task"}
      />
    );
  },
};

function extractCopyText(parts: readonly ConversationPart[]): string {
  return parts
    .filter((part): part is ConversationTextPart => part.kind === "text")
    .map((part) => part.text)
    .join("\n\n")
    .trim();
}

function safeHttpUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:"
      ? parsed.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function safeCodeLanguage(className: string | undefined): string | undefined {
  const candidate = className
    ?.split(/\s+/)
    .find((value) => value.startsWith("language-"))
    ?.slice("language-".length)
    .toLowerCase();
  return candidate && /^[a-z0-9_+-]{1,32}$/.test(candidate)
    ? candidate
    : undefined;
}

function codeLanguageLabel(language: string): string {
  return {
    js: "javascript",
    jsx: "JavaScript JSX",
    ts: "typescript",
    tsx: "TypeScript JSX",
  }[language] ?? language;
}

async function writeClipboardText(value: string): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }
  if (typeof document === "undefined") {
    throw new Error("Clipboard is unavailable.");
  }
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.append(textarea);
  textarea.select();
  const copied = document.execCommand?.("copy") ?? false;
  textarea.remove();
  if (!copied) throw new Error("Clipboard is unavailable.");
}
