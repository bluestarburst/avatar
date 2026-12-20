import { z } from "zod";
import type { AssistantTaskContext } from "./personaConversation.js";

/** A reply-state snapshot, not proof that a task or its tools succeeded.
 * Conversation updatedAt is deliberately excluded: it is not a completion time.
 */
export const assistantTaskSummarySchema = z.object({
  version: z.literal(1),
  unit: z.literal("conversation_response"),
  coverage: z.enum(["recent_local_chats", "unavailable"]),
  timing: z.literal("omitted"),
  hasMore: z.boolean(),
  items: z.array(z.object({
    label: z.string().min(1).max(160),
    state: z.enum(["queued", "running", "cancelling", "cancelled", "complete", "error", "interrupted"]),
  }).strict()).max(8),
}).strict();
export type AssistantTaskSummary = z.infer<typeof assistantTaskSummarySchema>;

export function assistantTaskSummary(context: AssistantTaskContext): AssistantTaskSummary {
  return assistantTaskSummarySchema.parse({
    version: 1, unit: "conversation_response", timing: "omitted", hasMore: context.hasMore,
    coverage: context.coverage === "unavailable" ? "unavailable" : "recent_local_chats",
    items: context.tasks.filter(row => row.state !== "idle").map(row => ({ label: row.title, state: row.state })),
  });
}

/** Intentionally narrow: do not turn document summaries or requests to act into status reads. */
export function isAssistantTaskSummaryRequest(text: string): boolean {
  const request = text.toLowerCase().replace(/[’]/g, "'")
    .replace(/\b(?:do not|don't) (?:call any tools or start tasks|use(?: any)? tools or start(?: any)? tasks)\.?/g, "")
    .trim();
  if (/\b(?:start|run|execute|create|write|send|delete|install|approve|remember|schedule|cancel|retry)\b/.test(request)) return false;
  return /\b(?:overview|summary|status|update)\b[\s\S]*\b(?:tasks|background work|current work|my work)\b/.test(request)
    || /\b(?:tasks|background work|current work)\b[\s\S]*\b(?:overview|summary|status|going|progress)\b/.test(request)
    || /^(?:please[, ]+)?what (?:are you|you're) working on\??$/.test(request);
}

/** Only validated snapshot facts enter prose; no model text or inferred dates are accepted. */
export function renderAssistantTaskSummary(input: AssistantTaskSummary): string {
  const summary = assistantTaskSummarySchema.parse(input);
  if (summary.coverage === "unavailable") return "I can’t read the recent work statuses, so I can’t give you a reliable update.";
  if (!summary.items.length) return "I don’t see work underway in the recent chats I can check. This doesn’t cover every background task.";
  const lines: string[] = ["Here’s what I can see in your recent chats:"];
  for (const state of ["error", "interrupted", "running", "queued", "cancelling", "cancelled", "complete"] as const) {
    const rows = summary.items.filter(row => row.state === state);
    if (!rows.length) continue;
    const name = rows.length === 1 ? `“${rows[0]!.label.replace(/[“”]/g, "'")}”` : `${rows.length} recent chats`;
    const many = rows.length > 1;
    lines.push({
      error: many ? `The last replies in ${name} ran into problems.` : `The last reply in ${name} ran into a problem.`,
      interrupted: many ? `The last replies in ${name} were interrupted.` : `The last reply in ${name} was interrupted.`,
      running: many ? `I’m working on replies in ${name}.` : `I’m working on a reply in ${name}.`,
      queued: many ? `${name} are waiting for replies.` : `${name} is waiting for a reply.`,
      cancelling: many ? `I’m stopping the replies in ${name}.` : `I’m stopping the reply in ${name}.`,
      cancelled: many ? `The last replies in ${name} were stopped.` : `The last reply in ${name} was stopped.`,
      complete: many ? `The replies in ${name} are ready.` : `The reply in ${name} is ready.`,
    }[state]);
  }
  lines.push(summary.hasMore ? "There may be more outside this recent snapshot." : "This is a recent chat snapshot, not a complete view of background tasks.");
  return lines.join(" ");
}
