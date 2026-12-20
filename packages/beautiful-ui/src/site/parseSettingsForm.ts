export type SettingsFormTone = "neutral" | "success" | "warning" | "danger";

export type SettingsFormField =
  | { key: string; label: string; description?: string; kind: "toggle"; value: boolean; previousValue?: boolean }
  | { key: string; label: string; description?: string; kind: "segmented" | "select"; value: string; previousValue?: string; options: string[] }
  | { key: string; label: string; description?: string; kind: "slider"; value: number; previousValue?: number; min: number; max: number; step: number; suffix?: string }
  | { key: string; label: string; description?: string; kind: "text" | "readonly"; value: string; previousValue?: string; tone?: SettingsFormTone };

export type SettingsFormSection = {
  title?: string;
  description?: string;
  fields: SettingsFormField[];
};

export type SettingsFormData = {
  title: string;
  subtitle?: string;
  mode: "inspect" | "form";
  status?: { label: string; tone?: SettingsFormTone };
  sections: SettingsFormSection[];
  submitLabel?: string;
  draftPrefix?: string;
};

export type SettingsFormValues = Record<string, boolean | string | number>;

const VALID_TONES = new Set<SettingsFormTone>(["neutral", "success", "warning", "danger"]);
const KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/** Parse a bounded `assistant-settings-form` JSON block; malformed payloads fall back to code. */
export function parseSettingsForm(input: string): SettingsFormData | null {
  if (input.length > 32_000) return null;
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;

  const title = boundedText(value.title, 120);
  if (!title) return null;

  const subtitle = value.subtitle === undefined ? undefined : boundedText(value.subtitle, 240);
  if (value.subtitle !== undefined && !subtitle) return null;

  if (value.mode !== "inspect" && value.mode !== "form") return null;
  const mode = value.mode;

  let status: SettingsFormData["status"];
  if (value.status !== undefined) {
    if (!isRecord(value.status)) return null;
    const label = boundedText(value.status.label, 48);
    if (!label) return null;
    const tone = parseOptionalTone(value.status.tone);
    if (tone === null) return null;
    status = tone ? { label, tone } : { label };
  }

  const submitLabel = value.submitLabel === undefined ? undefined : boundedText(value.submitLabel, 64);
  if (value.submitLabel !== undefined && !submitLabel) return null;

  const draftPrefix = value.draftPrefix === undefined ? undefined : boundedText(value.draftPrefix, 240);
  if (value.draftPrefix !== undefined && !draftPrefix) return null;

  if (!Array.isArray(value.sections) || value.sections.length < 1 || value.sections.length > 6) return null;

  const sections: SettingsFormSection[] = [];
  const seenKeys = new Set<string>();
  let totalFields = 0;

  for (const rawSection of value.sections) {
    if (!isRecord(rawSection) || !Array.isArray(rawSection.fields) || rawSection.fields.length < 1) return null;
    const sectionTitle = rawSection.title === undefined ? undefined : boundedText(rawSection.title, 80);
    if (rawSection.title !== undefined && !sectionTitle) return null;
    const sectionDescription = rawSection.description === undefined ? undefined : boundedText(rawSection.description, 240);
    if (rawSection.description !== undefined && !sectionDescription) return null;

    const fields: SettingsFormField[] = [];
    for (const rawField of rawSection.fields) {
      totalFields += 1;
      if (totalFields > 24) return null;
      const parsed = parseField(rawField, seenKeys);
      if (!parsed) return null;
      fields.push(parsed);
    }

    sections.push({
      ...(sectionTitle ? { title: sectionTitle } : {}),
      ...(sectionDescription ? { description: sectionDescription } : {}),
      fields,
    });
  }

  if (totalFields < 1) return null;

  return {
    title,
    ...(subtitle ? { subtitle } : {}),
    mode,
    ...(status ? { status } : {}),
    sections,
    ...(submitLabel ? { submitLabel } : {}),
    ...(draftPrefix ? { draftPrefix } : {}),
  };
}

export function initialSettingsFormValues(data: SettingsFormData): SettingsFormValues {
  const values: SettingsFormValues = {};
  for (const section of data.sections) {
    for (const field of section.fields) {
      values[field.key] = field.value;
    }
  }
  return values;
}

export function formatSettingsFieldValue(field: SettingsFormField, rawValue: boolean | string | number): string {
  if (field.kind === "toggle") return rawValue ? "On" : "Off";
  if (field.kind === "slider") return `${rawValue}${field.suffix ?? ""}`;
  return String(rawValue);
}

export function settingsFormDraft(data: SettingsFormData, values: SettingsFormValues): string {
  const allEditable: SettingsFormField[] = [];
  const modified: SettingsFormField[] = [];
  const proposed: SettingsFormField[] = [];

  for (const section of data.sections) {
    for (const field of section.fields) {
      if (field.kind === "readonly") continue;
      allEditable.push(field);
      const current = values[field.key] ?? field.value;
      if (current !== field.value) modified.push(field);
      else if (field.previousValue !== undefined && field.previousValue !== field.value) proposed.push(field);
    }
  }

  const chosen = modified.length > 0 ? modified : proposed.length > 0 ? proposed : allEditable;
  const prefix = data.draftPrefix ?? `Please apply these ${data.title} settings:`;
  if (chosen.length === 0) return prefix;

  const lines = chosen.map((field) => {
    const current = values[field.key] ?? field.value;
    return `- ${field.label}: ${formatSettingsFieldValue(field, current)}`;
  });
  return `${prefix}\n${lines.join("\n")}`;
}

function parseField(raw: unknown, seenKeys: Set<string>): SettingsFormField | null {
  if (!isRecord(raw)) return null;
  const key = boundedText(raw.key, 64);
  if (!key || !KEY_PATTERN.test(key) || seenKeys.has(key)) return null;
  const label = boundedText(raw.label, 80);
  if (!label) return null;
  const description = raw.description === undefined ? undefined : boundedText(raw.description, 240);
  if (raw.description !== undefined && !description) return null;

  const base = {
    key,
    label,
    ...(description ? { description } : {}),
  };

  switch (raw.kind) {
    case "toggle": {
      if (typeof raw.value !== "boolean") return null;
      if (raw.previousValue !== undefined && typeof raw.previousValue !== "boolean") return null;
      seenKeys.add(key);
      return {
        ...base,
        kind: "toggle",
        value: raw.value,
        ...(raw.previousValue !== undefined ? { previousValue: raw.previousValue } : {}),
      };
    }
    case "segmented":
    case "select": {
      if (!Array.isArray(raw.options)) return null;
      const minOptions = raw.kind === "segmented" ? 2 : 1;
      const maxOptions = raw.kind === "segmented" ? 8 : 20;
      if (raw.options.length < minOptions || raw.options.length > maxOptions) return null;
      const options: string[] = [];
      for (const item of raw.options) {
        const option = boundedText(item, 80);
        if (!option || options.includes(option)) return null;
        options.push(option);
      }
      const value = boundedText(raw.value, 80);
      if (!value || !options.includes(value)) return null;
      const previousValue = raw.previousValue === undefined ? undefined : boundedText(raw.previousValue, 80);
      if (previousValue === null) return null;
      seenKeys.add(key);
      return {
        ...base,
        kind: raw.kind,
        value,
        options,
        ...(previousValue !== undefined ? { previousValue } : {}),
      };
    }
    case "slider": {
      const { value, previousValue, min, max, step } = raw;
      if (!finiteNumber(value) || !finiteNumber(min) || !finiteNumber(max) || !finiteNumber(step)) return null;
      if (min >= max || step <= 0 || value < min || value > max) return null;
      if (previousValue !== undefined && !finiteNumber(previousValue)) return null;
      const suffix = raw.suffix === undefined ? undefined : boundedText(raw.suffix, 16, true);
      if (suffix === null) return null;
      seenKeys.add(key);
      return {
        ...base,
        kind: "slider",
        value,
        min,
        max,
        step,
        ...(previousValue !== undefined ? { previousValue } : {}),
        ...(suffix !== undefined ? { suffix } : {}),
      };
    }
    case "text":
    case "readonly": {
      const allowEmpty = raw.kind === "text";
      const value = boundedText(raw.value, 500, allowEmpty);
      if (value === null) return null;
      const previousValue = raw.previousValue === undefined ? undefined : boundedText(raw.previousValue, 500, true);
      if (previousValue === null) return null;
      const tone = parseOptionalTone(raw.tone);
      if (tone === null) return null;
      seenKeys.add(key);
      return {
        ...base,
        kind: raw.kind,
        value,
        ...(previousValue !== undefined ? { previousValue } : {}),
        ...(tone ? { tone } : {}),
      };
    }
    default:
      return null;
  }
}

function parseOptionalTone(value: unknown): SettingsFormTone | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === "string" && VALID_TONES.has(value as SettingsFormTone)
    ? (value as SettingsFormTone)
    : null;
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, maxLength: number, allowEmpty = false): string | null {
  if (typeof value !== "string" || value.length > maxLength || /[\u0000-\u001f\u007f]/.test(value)) return null;
  const text = value.trim();
  return text || (allowEmpty ? "" : null);
}
