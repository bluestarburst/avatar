import type { FineTuneField } from "../primitives/FineTuneCard.js";

export type ParsedFineTune = {
  title: string;
  fields: FineTuneField[];
  options: string[];
  optionLabel: string;
};

/** A bounded design inspector authored by Hermes, never an executable command. */
export function parseFineTune(input: string): ParsedFineTune | null {
  if (input.length > 8_000) return null;
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    return null;
  }
  if (!isRecord(value) || !Array.isArray(value.fields) || !Array.isArray(value.options)
    || value.fields.length < 2 || value.fields.length > 6
    || value.options.length < 2 || value.options.length > 6) return null;
  const title = boundedText(value.title, 100);
  const optionLabel = boundedText(value.optionLabel, 32);
  if (!title || !optionLabel) return null;

  const fields: FineTuneField[] = [];
  const keys = new Set<string>();
  for (const item of value.fields) {
    if (!isRecord(item)) return null;
    const key = boundedText(item.key, 32);
    const label = boundedText(item.label, 32);
    const suffix = item.suffix === undefined ? "" : boundedText(item.suffix, 8, true);
    const { value: initial, min, max, step } = item;
    if (!key || !/^[a-z][a-z0-9_]*$/.test(key) || keys.has(key)
      || !label || suffix === null
      || !integer(initial) || !integer(min) || !integer(max) || !integer(step)
      || min < 0 || max > 10_000 || min >= max || initial < min || initial > max
      || step < 1 || step > 100) return null;
    keys.add(key);
    fields.push({ key, label, value: initial, min, max, step, suffix });
  }

  const options: string[] = [];
  for (const item of value.options) {
    const option = boundedText(item, 40);
    if (!option || options.includes(option)) return null;
    options.push(option);
  }
  return { title, fields, options, optionLabel };
}

export function fineTuneDraft(data: ParsedFineTune, state: {
  segment: number;
  values: Record<string, number>;
  type: string;
}): string {
  const layout = ["row", "column", "grid"][state.segment] ?? "row";
  const properties = data.fields.map((field) =>
    `${field.label} ${state.values[field.key] ?? field.value}${field.suffix ?? ""}`);
  const variant = data.options.includes(state.type)
    ? `; ${data.optionLabel.toLowerCase()} ${state.type}` : "";
  return `Please use these settings for ${data.title}: ${layout} layout; ${properties.join("; ")}${variant}.`;
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, maxLength: number, allowEmpty = false): string | null {
  if (typeof value !== "string" || value.length > maxLength || /[\u0000-\u001f\u007f]/.test(value)) return null;
  const text = value.trim();
  return text || (allowEmpty ? "" : null);
}
