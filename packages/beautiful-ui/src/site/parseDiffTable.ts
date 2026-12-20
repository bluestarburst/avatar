import type { LiveDiffTableDataset } from "../primitives/DiffTable.js";

/** Accept only bounded, inert table edits from a completed Hermes reply. */
export function parseDiffTable(input: string): LiveDiffTableDataset | null {
  if (input.length > 24_000) return null;
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    return null;
  }
  if (!isRecord(value) || !Array.isArray(value.columns) || value.columns.length !== 3
    || !Array.isArray(value.rows) || value.rows.length < 1 || value.rows.length > 40) return null;
  const title = boundedText(value.title, 100);
  const columns = value.columns.map((column) => boundedText(column, 60));
  if (!title || columns.some((column) => column === null)) return null;
  const rows: LiveDiffTableDataset["rows"] = [];
  let hasChange = false;
  for (const row of value.rows) {
    if (!isRecord(row) || (row.kind !== "add" && row.kind !== "remove" && row.kind !== "context")
      || !Array.isArray(row.cells) || row.cells.length !== 3) return null;
    const cells = row.cells.map((cell) => boundedText(cell, 400, true));
    if (cells.some((cell) => cell === null) || !cells[0]) return null;
    if (row.kind !== "context") hasChange = true;
    rows.push({ kind: row.kind, cells: cells as [string, string, string] });
  }
  return hasChange ? { title, columns: columns as [string, string, string], rows } : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, maxLength: number, allowEmpty = false): string | null {
  if (typeof value !== "string" || value.length > maxLength) return null;
  const text = value.trim();
  return text || (allowEmpty ? "" : null);
}
