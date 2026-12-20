import { cva, type VariantProps } from "class-variance-authority";
import { CircleAlert, CircleCheck, Info, Loader2, TriangleAlert } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "./utils.js";

/* Badge adapted from t3code's coss-ui badge (MIT, apps/web/src/components/ui/badge.tsx). */
export const badgeVariants = cva(
  "inline-flex h-5 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-sm border border-transparent px-1.5 text-xs font-medium [&_svg]:size-3 [&_svg]:shrink-0",
  {
    defaultVariants: { variant: "secondary" },
    variants: {
      variant: {
        secondary: "bg-hover text-foreground",
        outline: "border-input text-foreground",
        primary: "bg-primary text-primary-foreground",
        info: "bg-info/10 text-info-foreground",
        success: "bg-success/10 text-success-foreground",
        warning: "bg-warning/10 text-warning-foreground",
        error: "bg-destructive/10 text-destructive-foreground",
      },
    },
  },
);

export function Badge({ className, variant, ...props }: ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
  return <span data-slot="badge" className={cn(badgeVariants({ variant }), className)} {...props} />;
}

const noticeIcons = { info: Info, success: CircleCheck, warning: TriangleAlert, error: CircleAlert };

/** An inline message block: icon, optional title and body on a tinted surface. */
export function Notice({ variant = "info", title, children, className, role, action }: {
  variant?: keyof typeof noticeIcons;
  title?: ReactNode;
  children?: ReactNode;
  className?: string;
  role?: string;
  action?: ReactNode;
}) {
  const Icon = noticeIcons[variant];
  return <div data-slot="notice" role={role ?? (variant === "error" ? "alert" : undefined)} className={cn(
    "flex min-w-0 items-start gap-2.5 rounded-lg border px-3 py-2.5 text-sm",
    variant === "info" && "border-border bg-secondary text-foreground",
    variant === "success" && "border-success/25 bg-success/5 text-foreground",
    variant === "warning" && "border-warning/30 bg-warning/5 text-foreground",
    variant === "error" && "border-destructive/30 bg-destructive/5 text-foreground",
    className)}>
    <Icon aria-hidden="true" className={cn("mt-0.5 size-4 shrink-0",
      variant === "info" && "text-muted-foreground", variant === "success" && "text-success-foreground",
      variant === "warning" && "text-warning-foreground", variant === "error" && "text-destructive-foreground")} />
    <div className="grid min-w-0 flex-1 gap-0.5 [overflow-wrap:anywhere]">
      {title ? <p className="font-medium">{title}</p> : null}
      {children ? <div className={title ? "text-muted-foreground" : undefined}>{children}</div> : null}
    </div>
    {action ? <div className="shrink-0">{action}</div> : null}
  </div>;
}

export function Spinner({ className }: { className?: string }) {
  return <Loader2 aria-hidden="true" className={cn("size-4 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none", className)} />;
}

/** One-line status or helper text beneath a control group. */
export function StatusText({ tone = "muted", className, ...props }: ComponentProps<"p"> & { tone?: "muted" | "default" | "error" | "success" }) {
  return <p className={cn("text-xs [overflow-wrap:anywhere]",
    tone === "muted" && "text-muted-foreground", tone === "default" && "text-foreground",
    tone === "error" && "text-destructive-foreground", tone === "success" && "text-success-foreground", className)} {...props} />;
}

export function Kbd({ className, ...props }: ComponentProps<"kbd">) {
  return <kbd className={cn("inline-flex h-5 min-w-5 items-center justify-center rounded-sm border border-border bg-secondary px-1 font-sans text-2xs font-medium text-muted-foreground", className)} {...props} />;
}
