export type ParsedInsight = {
  summary: string;
  metricLabel: string;
  metricValue: string;
  detail?: string;
  points?: number[];
};

export type ParsedInsights = {
  title: string;
  items: ParsedInsight[];
};

/** Data-only presentation. Values and plotted points must come from the answer's sources. */
export function parseInsights(input: string): ParsedInsights | null {
  if (input.length > 12_000) return null;
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    return null;
  }
  if (!isRecord(value) || !Array.isArray(value.items)
    || value.items.length < 1 || value.items.length > 5) return null;
  const title = boundedText(value.title, 80);
  if (!title) return null;
  const items: ParsedInsight[] = [];
  for (const item of value.items) {
    if (!isRecord(item)) return null;
    const summary = boundedText(item.summary, 500);
    const metricLabel = boundedText(item.metricLabel, 100);
    const metricValue = boundedText(item.metricValue, 100);
    if (!summary || !metricLabel || !metricValue) return null;
    const detail = item.detail === undefined ? undefined : boundedText(item.detail, 240);
    if (item.detail !== undefined && !detail) return null;
    let points: number[] | undefined;
    if (item.points !== undefined) {
      if (!Array.isArray(item.points) || item.points.length < 2 || item.points.length > 24
        || !item.points.every((point) => typeof point === "number" && Number.isFinite(point) && Math.abs(point) <= 1e12)) return null;
      points = item.points;
    }
    items.push({ summary, metricLabel, metricValue, detail: detail ?? undefined, points });
  }
  return { title, items };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, maxLength: number): string | null {
  return typeof value === "string" && value.length <= maxLength ? value.trim() || null : null;
}
