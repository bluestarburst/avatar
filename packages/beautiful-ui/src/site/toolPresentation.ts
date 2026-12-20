import type { ConversationToolPart } from "@assistant/ui";
import type { ToolStep } from "../primitives/ToolChips.js";

// Older ACP captures could contain a stringified multimodal object. Never
// place its image bytes or local cache path in an expandable chat row.
function displayableResult(value: string | null | undefined): string | null {
  if (!value) return null;
  if (/[_'\"]multimodal|data:image\/|base64,|shareable screenshot saved to/i.test(value)) {
    const capture = /capture mode=\w+\s+(\d+)x(\d+)\s+app=([^\s]+)\s+window=['\"]([^'\"]+)/i.exec(value);
    return capture ? `Captured ${capture[4]} · ${capture[1]} × ${capture[2]}` : "Image captured";
  }
  return value;
}

export function toolStepsForParts(tools: readonly ConversationToolPart[]): ToolStep[] {
  return tools.map((tool) => {
    const input = displayableResult(tool.inputText);
    const summary = displayableResult(tool.summary);
    const result = displayableResult(tool.resultText);
    return {
      id: tool.toolCallId,
      icon: "run",
      label: tool.title || tool.toolId,
      chip: toolStatusLabel(tool.toolStatus),
      tone: toolStatusTone(tool.toolStatus),
      mono: false,
      detailMono: Boolean(input || result),
      detail: [
        ...(input ? [{ text: "Command / arguments\n" + input }] : []),
        ...(summary ? [{ text: summary }] : []),
        ...(result && result !== summary ? [{ text: "Result / logs\n" + result }] : []),
      ],
      resultImages: tool.resultImages,
      // A live frame has no durable tool-call identity. Only the floating
      // AgentScreen uses it; inline rows render their own saved references.
    };
  });
}

export function toolStatusTone(status: ConversationToolPart["toolStatus"]): NonNullable<ToolStep["tone"]> {
  switch (status) {
    case "pending": return "neutral";
    case "running": return "accent";
    case "approval_required": return "orange";
    case "succeeded": return "green";
    case "failed": return "red";
    case "cancelled": return "neutral";
  }
}

function toolStatusLabel(status: ConversationToolPart["toolStatus"]): string {
  switch (status) {
    case "pending": return "Pending";
    case "running": return "Running";
    case "approval_required": return "Approval needed";
    case "succeeded": return "Completed";
    case "failed": return "Failed";
    case "cancelled": return "Cancelled";
  }
}
