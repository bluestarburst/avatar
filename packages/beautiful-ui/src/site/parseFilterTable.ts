import type { FilterTableLabels, TableRow } from "../primitives/FilterTable.js";

export type ParsedFilterTable = { labels: FilterTableLabels; rows: TableRow[] };

/** Accept only bounded, inert task data authored in the completed Hermes reply. */
export function parseFilterTable(input: string): ParsedFilterTable | null {
  if (input.length > 24_000) return null;
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    return null;
  }
  if (!isRecord(value) || !isRecord(value.columns) || !Array.isArray(value.rows)
    || value.rows.length === 0 || value.rows.length > 50) return null;
  const columns = value.columns;
  const task = boundedText(columns.task, 50);
  const date = boundedText(columns.date, 50);
  const status = boundedText(columns.status, 50);
  const owner = boundedText(columns.owner, 50);
  if (!task || !date || !status || !owner) return null;

  const rows: TableRow[] = [];
  for (const [index, candidate] of value.rows.entries()) {
    if (!isRecord(candidate)) return null;
    const name = boundedText(candidate.task, 160);
    const when = boundedText(candidate.date, 80);
    const who = boundedText(candidate.owner, 120);
    const state = candidate.status;
    if (!name || !when || !who || (state !== "todo" && state !== "progress" && state !== "done")) return null;
    rows.push({ id: `hermes-row-${index}`, task: name, date: when, owner: who, status: state });
  }
  return { labels: { columns: { task, date, status, owner } }, rows };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string" || value.length > maxLength) return null;
  return value.trim() || null;
}
