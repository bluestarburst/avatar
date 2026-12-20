import { useMemo, useState } from "react";
import { Button } from "../atoms/Button.js";
import { Chip } from "../atoms/Chip.js";
import { SegmentedControl } from "../atoms/SegmentedControl.js";
import { StatusPill } from "../atoms/StatusPill.js";
import { Switch } from "../atoms/Switch.js";
import { ValuePill } from "../atoms/ValuePill.js";
import {
  formatSettingsFieldValue,
  initialSettingsFormValues,
  type SettingsFormData,
  type SettingsFormField,
  type SettingsFormTone,
  type SettingsFormValues,
} from "../site/parseSettingsForm.js";

function mapTone(tone?: SettingsFormTone): "neutral" | "green" | "orange" | "red" {
  switch (tone) {
    case "success":
      return "green";
    case "warning":
      return "orange";
    case "danger":
      return "red";
    default:
      return "neutral";
  }
}

function ChangeValue({
  previous,
  current,
  tone,
}: {
  previous: string;
  current: string;
  tone?: "neutral" | "green" | "orange" | "red" | "accent";
}) {
  return (
    <span className="inline-flex flex-wrap items-center justify-end gap-1.5 text-[12px]">
      <ValuePill tone="neutral" className="line-through opacity-75">
        {previous}
      </ValuePill>
      <span aria-hidden="true" className="text-ink-3">→</span>
      <ValuePill tone={tone ?? "accent"}>{current}</ValuePill>
    </span>
  );
}

function InspectFieldValue({ field }: { field: SettingsFormField }) {
  const hasChange = field.previousValue !== undefined && field.previousValue !== field.value;
  if (hasChange) {
    const previous = formatSettingsFieldValue(field, field.previousValue!);
    const current = formatSettingsFieldValue(field, field.value);
    const tone = field.kind === "text" || field.kind === "readonly"
      ? (field.tone ? mapTone(field.tone) : "accent")
      : field.kind === "toggle"
        ? (field.value ? "green" : "neutral")
        : "accent";
    return <ChangeValue previous={previous} current={current} tone={tone} />;
  }

  switch (field.kind) {
    case "toggle":
      return (
        <StatusPill tone={field.value ? "green" : "neutral"} className="text-[12px]">
          {field.value ? "On" : "Off"}
        </StatusPill>
      );
    case "segmented":
    case "select":
      return <ValuePill tone="neutral">{field.value}</ValuePill>;
    case "slider":
      return (
        <ValuePill tone="neutral" className="tabular-nums">
          {field.value}
          {field.suffix ?? ""}
        </ValuePill>
      );
    case "text":
    case "readonly": {
      if (field.tone && field.tone !== "neutral") {
        return <StatusPill tone={mapTone(field.tone)} className="text-[12px]">{field.value}</StatusPill>;
      }
      if (!field.value) {
        return <span className="text-[12px] text-ink-3">—</span>;
      }
      if (field.value.length <= 36 && !/\s/.test(field.value)) {
        return <Chip tone="neutral">{field.value}</Chip>;
      }
      if (field.value.length <= 44) {
        return <ValuePill tone="neutral">{field.value}</ValuePill>;
      }
      return <span className="max-w-[260px] break-words text-right text-[12.5px] text-ink-2">{field.value}</span>;
    }
  }
}

export type SettingsFormCardProps = {
  data: SettingsFormData;
  onSubmit?: (values: SettingsFormValues) => void | Promise<void>;
  touchFriendly?: boolean;
};

export default function SettingsFormCard({
  data,
  onSubmit,
  touchFriendly = false,
}: SettingsFormCardProps) {
  const initialValues = useMemo(() => initialSettingsFormValues(data), [data]);
  const [values, setValues] = useState<SettingsFormValues>(initialValues);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const isForm = data.mode === "form";
  const allFields = useMemo(
    () => data.sections.flatMap((section) => section.fields),
    [data.sections],
  );
  const changedCount = useMemo(
    () => allFields.filter((field) => field.kind !== "readonly" && values[field.key] !== initialValues[field.key]).length,
    [allFields, initialValues, values],
  );

  function updateField(key: string, nextValue: boolean | string | number) {
    setValues((current) => ({ ...current, [key]: nextValue }));
    setSubmitted(false);
    setError("");
  }

  function resetForm() {
    setValues(initialValues);
    setSubmitted(false);
    setError("");
  }

  async function handleSubmit() {
    if (!onSubmit || busy) return;
    setBusy(true);
    setError("");
    try {
      await onSubmit(values);
      setSubmitted(true);
    } catch {
      setError("Could not add these settings to your draft. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-label={data.title}
      className="w-full overflow-hidden rounded-card bg-surface shadow-card"
    >
      {/* Header */}
      <div className="primitive-card-bar flex flex-wrap items-start justify-between gap-2.5 border-b border-line">
        <div className="min-w-0 flex-1">
          <h3 className="text-[13.5px] font-medium leading-snug text-ink">{data.title}</h3>
          {data.subtitle ? (
            <p className="mt-0.5 text-[12px] leading-snug text-ink-2">{data.subtitle}</p>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {data.status ? (
            <StatusPill tone={mapTone(data.status.tone)} className="text-[12px]">
              {data.status.label}
            </StatusPill>
          ) : null}
          {isForm && changedCount > 0 ? (
            <StatusPill tone="accent" className="text-[12px]">
              {changedCount === 1 ? "Modified" : `${changedCount} modified`}
            </StatusPill>
          ) : null}
        </div>
      </div>

      {/* Sections */}
      <div className="divide-y divide-line">
        {data.sections.map((section, sectionIndex) => (
          <div key={section.title ?? `section-${sectionIndex}`} className="primitive-card-pad flex flex-col gap-3">
            {section.title || section.description ? (
              <div>
                {section.title ? (
                  <p className="text-[11.5px] font-medium tracking-[0.02em] text-ink-3 uppercase">
                    {section.title}
                  </p>
                ) : null}
                {section.description ? (
                  <p className="mt-0.5 text-[12px] leading-snug text-ink-2">{section.description}</p>
                ) : null}
              </div>
            ) : null}

            <div className="flex flex-col gap-2.5">
              {section.fields.map((field) => {
                const currentValue = values[field.key] ?? field.value;
                const isEdited = isForm && field.kind !== "readonly" && currentValue !== initialValues[field.key];
                const stackControl = isForm && (field.kind === "slider" || field.kind === "text" || (field.kind === "segmented" && field.options.length > 3));

                return (
                  <div
                    key={field.key}
                    className={`flex gap-2 ${stackControl ? "flex-col items-stretch" : "flex-col sm:flex-row sm:items-center sm:justify-between sm:gap-4"}`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="text-[13px] font-medium text-ink">{field.label}</span>
                        {isEdited ? (
                          <span
                            aria-hidden="true"
                            className="size-1.5 shrink-0 rounded-full bg-accent"
                          />
                        ) : null}
                      </div>
                      {field.description ? (
                        <p className="mt-0.5 text-[12px] leading-snug text-ink-3">{field.description}</p>
                      ) : null}
                    </div>

                    <div className={`flex shrink-0 items-center ${stackControl ? "w-full" : "justify-end"}`}>
                      {!isForm || field.kind === "readonly" ? (
                        <InspectFieldValue field={field} />
                      ) : field.kind === "toggle" ? (
                        <Switch
                          checked={Boolean(currentValue)}
                          onChange={(next) => updateField(field.key, next)}
                          label={field.label}
                          touchFriendly={touchFriendly}
                        />
                      ) : field.kind === "segmented" ? (
                        <SegmentedControl
                          options={field.options}
                          value={String(currentValue)}
                          onChange={(next) => updateField(field.key, next)}
                          ariaLabel={field.label}
                          touchFriendly={touchFriendly}
                          className={stackControl ? "w-full" : ""}
                        />
                      ) : field.kind === "select" ? (
                        <div className="relative min-w-[160px] max-w-full">
                          <select
                            aria-label={field.label}
                            value={String(currentValue)}
                            onChange={(event) => updateField(field.key, event.target.value)}
                            className={`w-full appearance-none rounded-control border border-line bg-field pl-2.5 pr-7 text-[12.5px] font-medium text-ink transition-colors duration-150 hover:border-line-strong focus:border-accent ${
                              touchFriendly ? "min-h-11" : "h-8"
                            }`}
                          >
                            {field.options.map((option) => (
                              <option key={option} value={option}>
                                {option}
                              </option>
                            ))}
                          </select>
                          <svg
                            width="12"
                            height="12"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="var(--ink-3)"
                            strokeWidth="2.4"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                            className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2"
                          >
                            <path d="M6 9l6 6 6-6" />
                          </svg>
                        </div>
                      ) : field.kind === "slider" ? (
                        <div className="flex w-full items-center gap-3">
                          <input
                            type="range"
                            aria-label={field.label}
                            min={field.min}
                            max={field.max}
                            step={field.step}
                            value={Number(currentValue)}
                            onChange={(event) => updateField(field.key, Number(event.target.value))}
                            className={`min-w-0 flex-1 cursor-pointer accent-[var(--accent)] ${touchFriendly ? "min-h-11" : "h-5"}`}
                          />
                          <ValuePill tone={isEdited ? "accent" : "neutral"} className="shrink-0 tabular-nums">
                            {currentValue}
                            {field.suffix ?? ""}
                          </ValuePill>
                        </div>
                      ) : (
                        <input
                          type="text"
                          aria-label={field.label}
                          value={String(currentValue)}
                          onChange={(event) => updateField(field.key, event.target.value)}
                          className={`w-full rounded-control border border-line bg-field px-2.5 text-[13px] text-ink transition-colors duration-150 placeholder:text-ink-3 hover:border-line-strong focus:border-accent ${
                            touchFriendly ? "min-h-11" : "h-8"
                          }`}
                        />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {/* Footer for interactive forms */}
      {isForm && onSubmit ? (
        <div className="primitive-card-footer flex flex-wrap items-center justify-between gap-2 border-t border-line bg-inset/50">
          <p className="text-[11.5px] text-ink-3">
            {submitted ? "Added to draft. Review and send when ready." : "Changes take effect only after you send the draft."}
          </p>
          <div className="flex items-center gap-1.5">
            {changedCount > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={resetForm}
                className={touchFriendly ? "min-h-11 px-3" : ""}
              >
                Reset
              </Button>
            ) : null}
            <Button
              type="button"
              variant={submitted ? "success" : "accent"}
              size="sm"
              disabled={busy}
              onClick={() => void handleSubmit()}
              className={touchFriendly ? "min-h-11 px-3.5" : ""}
            >
              {busy ? "Adding…" : submitted ? "Added to draft" : (data.submitLabel ?? "Add to draft")}
            </Button>
          </div>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="border-t border-line px-3 py-2 text-[12px] text-red">
          {error}
        </p>
      ) : null}
    </section>
  );
}
