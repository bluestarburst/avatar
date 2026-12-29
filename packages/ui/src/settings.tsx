import { useId, type ComponentProps, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { Switch } from "./switch.js";
import { cn } from "./lib/utils.js";

/*
 * Settings headings. Each level is smaller than the one above it, so nothing on
 * a page can outgrow its title. Settings files must not size their own headings
 * (enforced by apps/desktop/tests/settings-headings.test.tsx):
 *   page     28px  the page title, once, drawn by SettingsLayout
 *   feature  20px  the one thing a page or subpage opens with
 *   section  16px  the name of a card or group
 * Row titles inside a card are 14px. Headings and any text outside a card start
 * at the column's left edge, level with the cards: give them no left padding.
 */
export const settingsHeadingLevels = {
  page: { tag: "h1", className: "text-display font-semibold tracking-tight" },
  feature: { tag: "h2", className: "text-xl font-semibold" },
  section: { tag: "h2", className: "text-base font-semibold" },
} as const;

export function SettingsHeading({ level, className, ...props }: Omit<ComponentProps<"h2">, "className"> & {
  level: keyof typeof settingsHeadingLevels;
  /** Layout only (flex, gap); size, weight and colour come from the level. */
  className?: string;
}) {
  const { tag: Tag, className: levelClass } = settingsHeadingLevels[level];
  return <Tag data-settings-heading={level} className={cn("min-w-0 text-foreground [overflow-wrap:anywhere]", className, levelClass)} {...props} />;
}

/*
 * Settings composition after t3code's settingsLayout (MIT,
 * apps/web/src/components/settings/settingsLayout.tsx). A section is a titled
 * borderless card of rows. Every row is at least 56px tall with the same inset;
 * its label takes the remaining width and its control is right-aligned.
 * Give a row a description only when its title and control leave a real question.
 */
export function SettingsSection({ title, description, icon: Icon, actions, headerAction, children, className, ...props }: Omit<ComponentProps<"section">, "title"> & {
  /** Leave out when the page title already names the card, and pass `aria-label`. */
  title?: string;
  description?: ReactNode;
  icon?: LucideIcon;
  actions?: ReactNode;
  headerAction?: ReactNode;
}) {
  const headingId = useId();
  return <section data-slot="settings-section" aria-labelledby={props["aria-label"] || !title ? undefined : headingId} className={cn("grid min-w-0 gap-2.5", className)} {...props}>
    {title || description || headerAction ? <header className="flex min-h-7 items-end justify-between gap-4">
      <div className="grid min-w-0 gap-0.5">
        {title ? <SettingsHeading level="section" id={headingId} className="flex items-center gap-2">
          {Icon ? <Icon className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" /> : null}{title}
        </SettingsHeading> : null}
        {description ? <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{description}</p> : null}
      </div>
      {headerAction ? <div className="flex shrink-0 items-center gap-2">{headerAction}</div> : null}
    </header> : null}
    {children || actions ? <SettingsGroup>
      {children}
      {actions ? <SettingsFooter>{actions}</SettingsFooter> : null}
    </SettingsGroup> : null}
  </section>;
}

/** The card. Direct children are padded and divided; `data-flush` children manage their own padding (lists). */
export function SettingsGroup({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="settings-group" className={cn(
    "min-w-0 overflow-hidden rounded-xl bg-card text-sm",
    "[&>*:not([data-flush])]:px-5 [&>*:not([data-flush])]:py-2.5",
    className)} {...props} />;
}

/** Label and description on the left, one control on the right; stacks below 32rem. */
export function SettingsRow({ title, description, control, status, children, htmlFor, className, ...props }: Omit<ComponentProps<"div">, "title"> & {
  title: ReactNode;
  description?: ReactNode;
  control?: ReactNode;
  status?: ReactNode;
  htmlFor?: string;
}) {
  const Title = htmlFor ? "label" : "h3";
  // Plain flex-wrap, not a container query: WebView2 skips relayout of
  // `container-type` rows when their text changes, collapsing them to 0px.
  return <div data-slot="settings-row" className={cn("min-w-0", className)} {...props}>
    <div className="flex min-h-9 flex-wrap items-center gap-x-6 gap-y-2.5">
      <div className="grid min-w-0 flex-[1_1_7rem] sm:basis-48 gap-0.5">
        <Title htmlFor={htmlFor} className="text-sm font-medium leading-5 text-foreground [overflow-wrap:anywhere]">{title}</Title>
        {description ? <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{description}</p> : null}
        {status ? <div className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{status}</div> : null}
      </div>
      {control ? <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2 [&>[data-slot=select-trigger]]:w-42 sm:[&>[data-slot=select-trigger]]:w-60 [&>[data-slot=select-trigger]]:max-w-full">{control}</div> : null}
    </div>
    {children ? <div className="mt-3 grid min-w-0 gap-3">{children}</div> : null}
  </div>;
}

/** A row whose control is a switch. The switch's accessible name is the label. */
export function ToggleField({ label, selected, onChange, description, icon: Icon, disabled }: {
  label: string;
  selected: boolean;
  onChange(value: boolean): void;
  description?: ReactNode;
  icon?: LucideIcon;
  disabled?: boolean;
}) {
  const id = useId();
  return <SettingsRow htmlFor={id} aria-disabled={disabled || undefined}
    title={Icon ? <span className="inline-flex items-center gap-2"><Icon className="size-4 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />{label}</span> : label}
    description={description ? <span id={`${id}-description`}>{description}</span> : undefined}
    control={<Switch id={id} checked={selected} disabled={disabled} aria-describedby={description ? `${id}-description` : undefined} onCheckedChange={onChange} />} />;
}

/** Status on the left, actions on the right, at the end of a group. */
export function SettingsFooter({ status, children, className }: { status?: ReactNode; children?: ReactNode; className?: string }) {
  return <div data-slot="settings-footer" className={cn("flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 empty:hidden", className)}>
    <div className="min-w-[12rem] flex-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">{status}</div>
    {children ? <div className="ms-auto flex shrink-0 items-center justify-end gap-2">{children}</div> : null}
  </div>;
}

/** Page frame for a settings destination: a readable column with 32px between sections. */
export function SettingsPage({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("mx-auto grid w-full max-w-2xl min-w-0 gap-8", className)} {...props} />;
}
