export type ParsedRecommendationOption = {
  title: string;
  detail: string;
  draft: string;
};

export type ParsedRecommendation = {
  title: string;
  options: ParsedRecommendationOption[];
};

/** Completed Hermes text may describe options; no action is taken by parsing it. */
export function parseRecommendation(input: string): ParsedRecommendation | null {
  if (input.length > 16_000) return null;
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    return null;
  }
  if (!isRecord(value) || !Array.isArray(value.options)
    || value.options.length === 0 || value.options.length > 4) return null;
  const title = boundedText(value.title, 160);
  if (!title) return null;
  const options: ParsedRecommendationOption[] = [];
  for (const item of value.options) {
    if (!isRecord(item)) return null;
    const optionTitle = boundedText(item.title, 120);
    const detail = boundedText(item.detail, 500);
    const draft = boundedText(item.draft, 2_000);
    if (!optionTitle || !detail || !draft) return null;
    options.push({ title: optionTitle, detail, draft });
  }
  return { title, options };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, maxLength: number): string | null {
  return typeof value === "string" && value.length <= maxLength ? value.trim() || null : null;
}
