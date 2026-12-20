import { isBookkeepingRow } from "./DivergenceTranscript.js";

export type ApprovalSummaryRow = {
  label: string;
  value: string;
  previousValue?: string;
};

export type ApprovalPromptQuestion = {
  q: string;
  type: "radio" | "check";
  options: string[];
};

export type ApprovalPromptData = {
  title: string;
  detail?: string;
  badge?: string;
  summary?: ApprovalSummaryRow[];
  questions?: ApprovalPromptQuestion[];
  approveLabel?: string;
  denyLabel?: string;
  approveDraft?: string;
  denyDraft?: string;
};

export type ApprovalCandidateMessage = {
  id?: string;
  messageId?: string;
  role: string;
  text?: string;
  parts?: readonly unknown[];
  status?: string;
};

/** Parse a bounded `assistant-approval` JSON block; malformed payloads fall back to code. */
export function parseApprovalPrompt(input: string): ApprovalPromptData | null {
  if (input.length > 16_000) return null;
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;

  const title = boundedText(value.title, 160);
  if (!title) return null;

  const detail = value.detail === undefined ? undefined : boundedText(value.detail, 600);
  if (value.detail !== undefined && !detail) return null;

  const badge = value.badge === undefined ? undefined : boundedText(value.badge, 48);
  if (value.badge !== undefined && !badge) return null;

  const approveLabel = value.approveLabel === undefined ? undefined : boundedText(value.approveLabel, 48);
  if (value.approveLabel !== undefined && !approveLabel) return null;

  const denyLabel = value.denyLabel === undefined ? undefined : boundedText(value.denyLabel, 48);
  if (value.denyLabel !== undefined && !denyLabel) return null;

  const approveDraft = value.approveDraft === undefined ? undefined : boundedText(value.approveDraft, 1_000);
  if (value.approveDraft !== undefined && !approveDraft) return null;

  const denyDraft = value.denyDraft === undefined ? undefined : boundedText(value.denyDraft, 1_000);
  if (value.denyDraft !== undefined && !denyDraft) return null;

  let summary: ApprovalSummaryRow[] | undefined;
  if (value.summary !== undefined) {
    if (!Array.isArray(value.summary) || value.summary.length < 1 || value.summary.length > 12) return null;
    summary = [];
    for (const rawRow of value.summary) {
      if (!isRecord(rawRow)) return null;
      const label = boundedText(rawRow.label, 64);
      const rowValue = boundedText(rawRow.value, 200);
      const previousValue = rawRow.previousValue === undefined ? undefined : boundedText(rawRow.previousValue, 200);
      if (!label || !rowValue || (rawRow.previousValue !== undefined && !previousValue)) return null;
      summary.push({
        label,
        value: rowValue,
        ...(previousValue ? { previousValue } : {}),
      });
    }
  }

  let questions: ApprovalPromptQuestion[] | undefined;
  if (value.questions !== undefined) {
    if (!Array.isArray(value.questions) || value.questions.length < 1 || value.questions.length > 4) return null;
    questions = [];
    for (const rawQuestion of value.questions) {
      if (!isRecord(rawQuestion)) return null;
      const q = boundedText(rawQuestion.q, 200);
      if (!q || (rawQuestion.type !== "radio" && rawQuestion.type !== "check")) return null;
      if (!Array.isArray(rawQuestion.options) || rawQuestion.options.length < 2 || rawQuestion.options.length > 8) return null;
      const options: string[] = [];
      for (const rawOption of rawQuestion.options) {
        const option = boundedText(rawOption, 120);
        if (!option || options.includes(option)) return null;
        options.push(option);
      }
      questions.push({ q, type: rawQuestion.type, options });
    }
  }

  return {
    title,
    ...(detail ? { detail } : {}),
    ...(badge ? { badge } : {}),
    ...(summary ? { summary } : {}),
    ...(questions ? { questions } : {}),
    ...(approveLabel ? { approveLabel } : {}),
    ...(denyLabel ? { denyLabel } : {}),
    ...(approveDraft ? { approveDraft } : {}),
    ...(denyDraft ? { denyDraft } : {}),
  };
}

/** Extract the last valid `assistant-approval` fenced block from a settled assistant message. */
export function extractApprovalPromptFromText(text: string): ApprovalPromptData | null {
  if (!text.includes("```")) return null;
  const fence = /```([^\n]*)\n([\s\S]*?)```/g;
  let found: ApprovalPromptData | null = null;
  for (const match of text.matchAll(fence)) {
    const language = match[1]?.trim();
    if (language !== "assistant-approval") continue;
    const parsed = parseApprovalPrompt(match[2] ?? "");
    if (parsed) found = parsed;
  }
  return found;
}

/**
 * Returns the pending composer-docked approval prompt if and only if the latest
 * non-bookkeeping message in the active conversation is a settled assistant reply
 * containing a valid `assistant-approval` block.
 */
export function findLatestPendingApprovalPrompt(
  messages: ReadonlyArray<ApprovalCandidateMessage>,
): { messageId: string; prompt: ApprovalPromptData } | null {
  let latest: ApprovalCandidateMessage | undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const candidate = messages[i];
    if (!candidate || isBookkeepingRow(candidate)) continue;
    latest = candidate;
    break;
  }
  if (!latest || latest.role !== "assistant") return null;
  const settled = latest.status === undefined || latest.status === "final";
  if (!settled) return null;

  const textFromParts = (latest.parts ?? [])
    .filter((part): part is { kind: "text"; text: string } =>
      isRecord(part) && part.kind === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n\n");
  const fullText = textFromParts || latest.text || "";
  const prompt = extractApprovalPromptFromText(fullText);
  if (!prompt) return null;
  const messageId = latest.id ?? latest.messageId;
  if (!messageId) return null;
  return { messageId, prompt };
}

export function formatApprovalPromptAnswers(
  prompt: ApprovalPromptData,
  answers: Record<number, number[]>,
  customAnswers?: Record<number, string>,
): string {
  const questions = prompt.questions ?? [];
  if (questions.length === 0) return formatApprovalPromptDecision(prompt, "approve");

  const lines: string[] = [];
  for (let index = 0; index < questions.length; index += 1) {
    const question = questions[index]!;
    const picked = (answers[index] ?? [])
      .map((optionIndex) => question.options[optionIndex])
      .filter((option): option is string => Boolean(option));
    const custom = customAnswers?.[index]?.trim();
    if (custom) picked.push(custom);
    if (picked.length > 0) {
      lines.push(`- ${question.q}: ${picked.join(", ")}`);
    }
  }
  if (lines.length === 0) {
    return formatApprovalPromptDecision(prompt, "approve");
  }
  if (lines.length === 1 && questions.length === 1) {
    return `${prompt.title} — ${lines[0]!.slice(2)}`;
  }
  return `${prompt.title}:\n${lines.join("\n")}`;
}

export function formatApprovalPromptDecision(
  prompt: ApprovalPromptData,
  decision: "approve" | "deny",
): string {
  if (decision === "approve") {
    return prompt.approveDraft ?? `Approved: ${prompt.title}. Please proceed.`;
  }
  return prompt.denyDraft ?? `Cancelled: ${prompt.title}. Do not apply these changes.`;
}

/**
 * Parses `avatar` shell invocations into a human-readable badge and summary rows
 * so live approval cards surface clear intent alongside the raw command.
 */
export function summarizeApprovalCommand(
  command: string,
): { badge: string; summary: ApprovalSummaryRow[] } | null {
  const tokens = unwrapAssistantCtlTokens(command);
  if (!tokens || tokens.length === 0) return null;

  const [group, action, ...rest] = tokens;
  if (!group) return null;

  const { positional, flags } = parseFlags(rest);

  if (group === "models") {
    if (action === "pull") {
      const model = positional[0] ?? flags.model ?? flags.name;
      const summary: ApprovalSummaryRow[] = [{ label: "Action", value: "Pull model" }];
      if (model) summary.push({ label: "Model", value: model });
      if (flags.provider) summary.push({ label: "Provider", value: flags.provider });
      if (flags.engine) summary.push({ label: "Engine", value: flags.engine });
      return { badge: "Model download", summary };
    }
    if (action === "remove" || action === "delete" || action === "rm") {
      const model = positional[0] ?? flags.model ?? flags.name;
      const summary: ApprovalSummaryRow[] = [{ label: "Action", value: "Remove model" }];
      if (model) summary.push({ label: "Model", value: model });
      return { badge: "Model change", summary };
    }
    return {
      badge: "Models",
      summary: [{ label: "Action", value: action ? `models ${action}` : "Inspect models" }],
    };
  }

  if (group === "config") {
    if (action === "apply") {
      const summary: ApprovalSummaryRow[] = [{ label: "Action", value: "Apply configuration" }];
      if (flags.profile) summary.push({ label: "Profile", value: flags.profile });
      if (flags.key) summary.push({ label: "Setting", value: flags.key });
      if (flags.value) summary.push({ label: "Value", value: flags.value });
      if (flags.file) summary.push({ label: "File", value: flags.file });
      if (!flags.file && positional[0]) summary.push({ label: "Target", value: positional[0] });
      if (flags["dry-run"] !== undefined) summary.push({ label: "Mode", value: "Dry run" });
      return { badge: "Config change", summary };
    }
    if (action === "snapshot") {
      const subAction = positional[0];
      const snapshotId = positional[1] ?? flags.id ?? flags.snapshot;
      if (subAction === "restore") {
        const summary: ApprovalSummaryRow[] = [{ label: "Action", value: "Restore config snapshot" }];
        if (snapshotId) summary.push({ label: "Snapshot", value: snapshotId });
        return { badge: "Config restore", summary };
      }
      if (subAction === "create") {
        const summary: ApprovalSummaryRow[] = [{ label: "Action", value: "Create config snapshot" }];
        if (flags.label ?? positional[1]) summary.push({ label: "Label", value: (flags.label ?? positional[1])! });
        return { badge: "Config snapshot", summary };
      }
      return {
        badge: "Config snapshot",
        summary: [{ label: "Action", value: subAction ? `Snapshot ${subAction}` : "Inspect snapshots" }],
      };
    }
    return {
      badge: "Config",
      summary: [{ label: "Action", value: action ? `config ${action}` : "Inspect config" }],
    };
  }

  if (group === "profiles") {
    if (action === "put" || action === "update" || action === "set") {
      const profileId = positional[0] ?? flags.id ?? flags.profile;
      const summary: ApprovalSummaryRow[] = [{ label: "Action", value: "Update profile" }];
      if (profileId) summary.push({ label: "Profile", value: profileId });
      if (flags["display-name"]) summary.push({ label: "Name", value: flags["display-name"] });
      if (flags["model-config"]) summary.push({ label: "Model config", value: flags["model-config"] });
      if (flags["reply-length"]) summary.push({ label: "Reply length", value: flags["reply-length"] });
      if (flags["show-thinking"]) summary.push({ label: "Show thinking", value: flags["show-thinking"] });
      return { badge: "Profile update", summary };
    }
    if (action === "delete" || action === "remove" || action === "rm") {
      const profileId = positional[0] ?? flags.id ?? flags.profile;
      const summary: ApprovalSummaryRow[] = [{ label: "Action", value: "Remove profile" }];
      if (profileId) summary.push({ label: "Profile", value: profileId });
      return { badge: "Profile update", summary };
    }
    return {
      badge: "Profiles",
      summary: [{ label: "Action", value: action ? `profiles ${action}` : "Inspect profiles" }],
    };
  }

  if (group === "model-configs") {
    if (action === "put" || action === "update" || action === "set") {
      const configId = positional[0] ?? flags.id ?? flags.config;
      const summary: ApprovalSummaryRow[] = [{ label: "Action", value: "Update model config" }];
      if (configId) summary.push({ label: "Config", value: configId });
      if (flags.provider) summary.push({ label: "Provider", value: flags.provider });
      if (flags.model) summary.push({ label: "Model", value: flags.model });
      if (flags.device) summary.push({ label: "Device", value: flags.device });
      return { badge: "Model config", summary };
    }
    if (action === "delete" || action === "remove" || action === "rm") {
      const configId = positional[0] ?? flags.id ?? flags.config;
      const summary: ApprovalSummaryRow[] = [{ label: "Action", value: "Remove model config" }];
      if (configId) summary.push({ label: "Config", value: configId });
      return { badge: "Model config", summary };
    }
    return {
      badge: "Model config",
      summary: [{ label: "Action", value: action ? `model-configs ${action}` : "Inspect model configs" }],
    };
  }

  if (group === "devices") {
    if (action === "revoke") {
      const summary: ApprovalSummaryRow[] = [{ label: "Action", value: "Revoke paired device" }];
      if (positional[0]) summary.push({ label: "Device", value: positional[0] });
      return { badge: "Device access", summary };
    }
    if (action === "restore") {
      const summary: ApprovalSummaryRow[] = [{ label: "Action", value: "Restore paired device" }];
      if (positional[0]) summary.push({ label: "Device", value: positional[0] });
      return { badge: "Device access", summary };
    }
    return {
      badge: "Devices",
      summary: [{ label: "Action", value: action ? `devices ${action}` : "Inspect devices" }],
    };
  }

  const labelAction = [group, action].filter(Boolean).join(" ");
  const summary: ApprovalSummaryRow[] = [{ label: "Command", value: labelAction }];
  if (positional[0]) summary.push({ label: "Target", value: positional[0] });
  return { badge: "Assistant control", summary };
}

function unwrapAssistantCtlTokens(command: string): string[] | null {
  const trimmed = command.trim();
  if (!trimmed) return null;

  const direct = findAssistantCtlArgs(tokenizeShell(trimmed));
  if (direct) return direct;

  // Handle shell wrappers like `bash -lc "avatar ..."` or `pwsh -Command "avatar ..."`
  const outer = tokenizeShell(trimmed);
  for (let i = 0; i < outer.length - 1; i += 1) {
    const token = outer[i]!.toLowerCase();
    if (token === "-c" || token === "-lc" || token === "-command") {
      const nested = findAssistantCtlArgs(tokenizeShell(outer[i + 1]!));
      if (nested) return nested;
    }
  }
  return null;
}

const COMMAND_SEPARATORS = new Set(["&&", "||", ";", "|", "&", "sudo", "exec", "command"]);

/** The `avatar` CLI only where a command starts, so a path such as `~/Avatar` is not taken for it. */
function findAssistantCtlArgs(tokens: string[]): string[] | null {
  let atCommand = true;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (COMMAND_SEPARATORS.has(token)) { atCommand = true; continue; }
    if (!atCommand) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue;
    const normalized = token.replace(/\\/g, "/").split("/").pop()?.toLowerCase();
    if (normalized === "avatar" || normalized === "avatar.exe") {
      return tokens.slice(i + 1);
    }
    atCommand = false;
  }
  return null;
}

function tokenizeShell(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      // Preserve Windows path separators unless escaping quotes/whitespace
      const next = input[i + 1];
      if (next === '"' || next === "'" || next === " " || next === "\\") {
        escaping = true;
        continue;
      }
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function parseFlags(tokens: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq > 2) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = tokens[i + 1];
        if (next && !next.startsWith("-")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = "true";
        }
      }
    } else if (!token.startsWith("-")) {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string" || value.length > maxLength || /[\u0000-\u001f\u007f]/.test(value)) return null;
  const text = value.trim();
  return text || null;
}
