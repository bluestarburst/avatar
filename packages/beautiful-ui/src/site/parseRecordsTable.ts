import type { RecordsTableDataset } from "../primitives/RecordsTable.js";

/** Parse only bounded display data from a completed Hermes reply. */
export function parseRecordsTable(input: string): RecordsTableDataset | null {
  if (input.length > 24_000) return null;
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    return null;
  }
  if (!isRecord(value) || !Array.isArray(value.columns) || !Array.isArray(value.rows)) return null;
  const title = boundedText(value.title, 100);
  if (!title || value.columns.length < 2 || value.columns.length > 8
    || value.rows.length < 1 || value.rows.length > 100) return null;
  const columns = value.columns.map((column) => boundedText(column, 60));
  if (columns.some((column) => column === null)) return null;
  const rows: string[][] = [];
  for (const candidate of value.rows) {
    if (!Array.isArray(candidate) || candidate.length !== columns.length) return null;
    const cells = candidate.map((cell) => boundedText(cell, 400, true));
    if (cells.some((cell) => cell === null)) return null;
    rows.push(cells as string[]);
  }
  return { title, columns: columns as string[], rows };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, maxLength: number, allowEmpty = false): string | null {
  if (typeof value !== "string" || value.length > maxLength) return null;
  const text = value.trim();
  return text || (allowEmpty ? "" : null);
}
