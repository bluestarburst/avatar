import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "./utils.js";

/*
 * Adapted from t3code's coss-ui button (MIT, apps/web/src/components/ui/button.tsx).
 * Desktop-only geometry: 32px default controls, 8px radius, 14px medium text.
 */
export const buttonVariants = cva(
  "relative inline-flex shrink-0 cursor-pointer select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border text-sm font-medium outline-none transition-[background-color,box-shadow,color,scale] [&:active:not([aria-haspopup]):not(:disabled)]:scale-[0.98] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60 aria-disabled:pointer-events-none aria-disabled:opacity-60 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    defaultVariants: { size: "default", variant: "default" },
    variants: {
      variant: {
        default: "border-primary bg-primary text-primary-foreground shadow-xs/10 hover:bg-primary/90 data-[pressed]:bg-primary/90",
        secondary: "border-input bg-card text-foreground shadow-control hover:bg-hover data-[popup-open]:bg-hover dark:bg-field dark:hover:bg-hover-strong [&_svg:not([class*='text-'])]:text-muted-foreground",
        outline: "border-input bg-card text-foreground shadow-control hover:bg-hover data-[popup-open]:bg-hover dark:bg-field dark:hover:bg-hover-strong [&_svg:not([class*='text-'])]:text-muted-foreground",
        ghost: "border-transparent text-foreground hover:bg-hover data-[popup-open]:bg-hover [&_svg:not([class*='text-'])]:text-muted-foreground",
        "ghost-muted": "border-transparent text-muted-foreground hover:bg-hover hover:text-foreground data-[popup-open]:bg-hover data-[popup-open]:text-foreground",
        destructive: "border-destructive bg-destructive text-white shadow-xs/10 hover:bg-destructive/90",
        "destructive-outline": "border-input bg-card text-destructive-foreground shadow-control hover:border-destructive/40 hover:bg-destructive/5 dark:bg-field",
        link: "h-auto border-transparent px-0 text-primary-text underline-offset-4 hover:underline",
      },
      size: {
        default: "h-8 px-3",
        sm: "h-7 gap-1 px-2.5",
        xs: "h-6 gap-1 rounded-md px-2 text-xs [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-9 px-3.5",
        icon: "size-8 p-0",
        "icon-sm": "size-7 p-0",
        "icon-xs": "size-6 rounded-md p-0 [&_svg:not([class*='size-'])]:size-3.5",
      },
    },
  },
);

export type ButtonVariant = NonNullable<VariantProps<typeof buttonVariants>["variant"]>;
export type ButtonSize = NonNullable<VariantProps<typeof buttonVariants>["size"]>;
export type ButtonProps = ComponentProps<"button"> & { variant?: ButtonVariant; size?: ButtonSize };

export function Button({ className, variant, size, type = "button", title, ...props }: ButtonProps) {
  const iconOnly = size === "icon" || size === "icon-sm" || size === "icon-xs";
  return <button
    data-slot="button"
    type={type}
    title={title ?? (iconOnly && typeof props["aria-label"] === "string" ? props["aria-label"] : undefined)}
    className={cn(buttonVariants({ variant, size }), className)}
    {...props}
  />;
}
