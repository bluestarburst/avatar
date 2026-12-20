export type ParsedFlowStep = {
  title: string;
  detail: string;
  kind?: string;
};

export type ParsedFlowchart = {
  title: string;
  steps: ParsedFlowStep[];
};

/** Linear, data-only flow. No agent-authored action or arbitrary graph code runs. */
export function parseFlowchart(input: string): ParsedFlowchart | null {
  if (input.length > 10_000) return null;
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    return null;
  }
  if (!isRecord(value) || !Array.isArray(value.steps)
    || value.steps.length < 2 || value.steps.length > 8) return null;
  const title = boundedText(value.title, 100);
  if (!title) return null;
  const steps: ParsedFlowStep[] = [];
  for (const step of value.steps) {
    if (!isRecord(step)) return null;
    const stepTitle = boundedText(step.title, 100);
    const detail = boundedText(step.detail, 280);
    const kind = step.kind === undefined ? undefined : boundedText(step.kind, 30);
    if (!stepTitle || !detail || (step.kind !== undefined && !kind)) return null;
    steps.push({ title: stepTitle, detail, kind: kind ?? undefined });
  }
  return { title, steps };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, maxLength: number): string | null {
  return typeof value === "string" && value.length <= maxLength ? value.trim() || null : null;
}
