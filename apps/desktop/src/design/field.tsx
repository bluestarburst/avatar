import type { ComponentProps, ReactNode } from "react";
import { controlSurface } from "@assistant/ui";
import { cn } from "./utils.js";

/*
 * Field controls adapted from t3code's coss-ui input, textarea and label
 * (MIT, apps/web/src/components/ui). Inputs share the 32px control height,
 * 8px radius, input border and inset focus ring with buttons and selects.
 */
export { controlSurface };

export function Label({ className, ...props }: ComponentProps<"label">) {
  return <label data-slot="label" className={cn("inline-flex items-center gap-2 text-sm font-medium leading-5 text-foreground", className)} {...props} />;
}

export function Input({ className, type, ...props }: ComponentProps<"input">) {
  return <input
    data-slot="input"
    type={type}
    className={cn(controlSurface, "h-8 w-full min-w-0 px-2.5", type === "search" && "[&::-webkit-search-cancel-button]:appearance-none", className)}
    {...props}
  />;
}

export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return <textarea
    data-slot="textarea"
    className={cn(controlSurface, "block min-h-20 w-full min-w-0 resize-y px-2.5 py-1.5 leading-5 [overflow-wrap:anywhere]", className)}
    {...props}
  />;
}

/** Native checkbox on the control palette, 16px with a 4px radius. */
export function Checkbox({ className, ...props }: Omit<ComponentProps<"input">, "type">) {
  return <input data-slot="checkbox" type="checkbox" className={cn(
    "relative size-4 shrink-0 cursor-pointer appearance-none rounded-sm border border-input bg-card shadow-control outline-none transition-colors dark:bg-field",
    "checked:border-primary checked:bg-primary checked:after:absolute checked:after:start-[5px] checked:after:top-[2px] checked:after:h-[8px] checked:after:w-[4px] checked:after:rotate-45 checked:after:border-r-2 checked:after:border-b-2 checked:after:border-white checked:after:content-['']",
    "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-60",
    className)} {...props} />;
}

/** A checkbox with its label on one 32px line. */
export function CheckboxField({ label, className, ...props }: Omit<ComponentProps<"input">, "type"> & { label: ReactNode }) {
  return <label className={cn("flex min-h-8 min-w-0 cursor-pointer items-center gap-2.5 text-sm text-foreground has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60", className)}>
    <Checkbox {...props} /><span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
  </label>;
}

export function FieldDescription({ className, ...props }: ComponentProps<"p">) {
  return <p data-slot="field-description" className={cn("text-xs text-muted-foreground [overflow-wrap:anywhere]", className)} {...props} />;
}

export function FieldError({ className, ...props }: ComponentProps<"p">) {
  return <p role="alert" data-slot="field-error" className={cn("text-xs text-destructive-foreground [overflow-wrap:anywhere]", className)} {...props} />;
}

/** A stacked form field: label, control, then optional help text. */
export function Field({ label, description, error, children, className, htmlFor }: {
  label: ReactNode;
  description?: ReactNode;
  error?: ReactNode;
  children: ReactNode;
  className?: string;
  htmlFor?: string;
}) {
  return <div data-slot="field" className={cn("grid min-w-0 gap-1.5", className)}>
    {htmlFor ? <><Label htmlFor={htmlFor}>{label}</Label>{children}</>
      : <label className="grid min-w-0 gap-1.5"><span className="text-sm font-medium leading-5 text-foreground">{label}</span>{children}</label>}
    {description ? <FieldDescription>{description}</FieldDescription> : null}
    {error ? <FieldError>{error}</FieldError> : null}
  </div>;
}
