import { Select as SelectPrimitive } from "@base-ui/react/select";
import { Check, ChevronsUpDown } from "lucide-react";
import { useId, type ReactNode } from "react";
import { cn } from "./lib/utils.js";
import { controlSurface, floatingSurface } from "./surfaces.js";

/*
 * Select adapted from t3code's coss-ui select (MIT,
 * apps/web/src/components/ui/select.tsx) on Base UI. The trigger matches the
 * input surface; the popup uses the shared floating surface.
 */
export const Select = SelectPrimitive.Root;
export const SelectValue = SelectPrimitive.Value;
export const SelectGroup = SelectPrimitive.Group;

export function SelectTrigger({ className, children, size = "default", ...props }: SelectPrimitive.Trigger.Props & { size?: "default" | "sm" }) {
  return <SelectPrimitive.Trigger data-slot="select-trigger" className={cn(controlSurface,
    "inline-flex min-w-0 cursor-pointer select-none items-center justify-between gap-2 text-left focus-visible:ring-[3px] data-[popup-open]:border-ring data-[disabled]:cursor-not-allowed data-[disabled]:opacity-60",
    size === "sm" ? "h-7 px-2" : "h-8 px-2.5", className)} {...props}>
    {children}
    <SelectPrimitive.Icon className="-me-0.5 inline-flex shrink-0 text-muted-foreground"><ChevronsUpDown className="size-3.5" aria-hidden="true" /></SelectPrimitive.Icon>
  </SelectPrimitive.Trigger>;
}

export function SelectPopup({ className, children, align = "start", alignItemWithTrigger = false }: {
  className?: string;
  children: ReactNode;
  align?: SelectPrimitive.Positioner.Props["align"];
  alignItemWithTrigger?: boolean;
}) {
  return <SelectPrimitive.Portal>
    <SelectPrimitive.Positioner className="z-50 select-none" side="bottom" align={align} sideOffset={4} alignItemWithTrigger={alignItemWithTrigger}>
      <SelectPrimitive.Popup data-slot="select-popup" className={cn(floatingSurface, "min-w-(--anchor-width) max-w-[min(28rem,calc(100vw-2rem))]")}>
        <SelectPrimitive.List className={cn("max-h-[min(20rem,var(--available-height))] overflow-y-auto p-1", className)}>{children}</SelectPrimitive.List>
      </SelectPrimitive.Popup>
    </SelectPrimitive.Positioner>
  </SelectPrimitive.Portal>;
}

export function SelectItem({ className, children, description, ...props }: SelectPrimitive.Item.Props & { description?: ReactNode }) {
  return <SelectPrimitive.Item data-slot="select-item" className={cn(
    "grid min-h-7 cursor-pointer grid-cols-[minmax(0,1fr)_1rem] items-center gap-2 rounded-md px-2 py-1 text-sm text-foreground outline-none data-[highlighted]:bg-hover data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50",
    className)} {...props}>
    <span className="grid min-w-0 gap-0.5">
      <SelectPrimitive.ItemText className="min-w-0 [overflow-wrap:anywhere]">{children}</SelectPrimitive.ItemText>
      {description ? <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{description}</span> : null}
    </span>
    <SelectPrimitive.ItemIndicator className="inline-flex text-foreground"><Check className="size-3.5" aria-hidden="true" /></SelectPrimitive.ItemIndicator>
  </SelectPrimitive.Item>;
}

export type SelectOption = { id: string; label: string; description?: string; disabled?: boolean };

/** Options-driven select. Keeps a persisted value visible even when it is no longer offered. */
export function SelectControl({ label, value, options, onChange, disabled, size, className, placeholder = "Choose an option", id, "aria-describedby": ariaDescribedBy }: {
  label: string;
  value: string;
  options: readonly SelectOption[];
  onChange(value: string): void;
  disabled?: boolean;
  size?: "default" | "sm";
  className?: string;
  placeholder?: string;
  id?: string;
  "aria-describedby"?: string;
}) {
  const items = options.some(item => item.id === value) || !value ? options : [{ id: value, label: value }, ...options];
  return <Select value={value || null} disabled={disabled} items={items.map(item => ({ value: item.id, label: item.label }))}
    onValueChange={next => { if (next != null) onChange(String(next)); }}>
    <SelectTrigger id={id} aria-label={label} aria-describedby={ariaDescribedBy} size={size} className={cn("w-full", className)}>
      <SelectValue className="min-w-0 flex-1 truncate data-[placeholder]:text-muted-foreground">{(current: string | null) => items.find(item => item.id === current)?.label ?? placeholder}</SelectValue>
    </SelectTrigger>
    <SelectPopup>
      {items.map(item => <SelectItem key={item.id} value={item.id} disabled={item.disabled} label={item.label} description={item.description}>{item.label}</SelectItem>)}
    </SelectPopup>
  </Select>;
}

/** A stacked labelled select for forms; settings rows place a SelectControl beside their label instead. */
export function SelectField({ label, description, hiddenLabel = false, className, ...props }: Parameters<typeof SelectControl>[0] & {
  description?: ReactNode;
  hiddenLabel?: boolean;
}) {
  const id = useId();
  if (hiddenLabel) return <SelectControl id={id} label={label} className={className} {...props} />;
  return <div data-slot="field" className={cn("grid min-w-0 gap-1.5", className)}>
    <label htmlFor={id} className="text-sm font-medium leading-5 text-foreground">{label}</label>
    <SelectControl id={id} label={label} aria-describedby={description ? `${id}-description` : undefined} {...props} />
    {description ? <p id={`${id}-description`} data-slot="field-description" className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{description}</p> : null}
  </div>;
}
