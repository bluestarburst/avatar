import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "./utils.js";

/*
 * Adapted from t3code's coss-ui button (MIT, apps/web/src/components/ui/button.tsx).
 * Avatar geometry: 36px filled pills with 14px medium text.
 */
export const buttonVariants = cva(
  "relative inline-flex shrink-0 cursor-pointer select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-full border border-transparent text-sm font-medium outline-none transition-[background-color,box-shadow,color,scale] [&:active:not([aria-haspopup]):not(:disabled)]:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-60 aria-disabled:pointer-events-none aria-disabled:opacity-60 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    defaultVariants: { size: "default", variant: "default" },
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/90 data-[pressed]:bg-primary/90",
        secondary: "bg-hover text-foreground hover:bg-hover-strong data-[popup-open]:bg-hover-strong [&_svg:not([class*='text-'])]:text-muted-foreground",
        outline: "bg-hover text-foreground hover:bg-hover-strong data-[popup-open]:bg-hover-strong [&_svg:not([class*='text-'])]:text-muted-foreground",
        ghost: "text-foreground hover:bg-hover data-[popup-open]:bg-hover [&_svg:not([class*='text-'])]:text-muted-foreground",
        "ghost-muted": "text-muted-foreground hover:bg-hover hover:text-foreground data-[popup-open]:bg-hover data-[popup-open]:text-foreground",
        destructive: "bg-destructive text-on-destructive hover:bg-destructive/90",
        "destructive-outline": "bg-destructive/10 text-destructive-foreground hover:bg-destructive/20",
        link: "h-auto px-0 text-primary-text underline-offset-4 hover:underline",
      },
      size: {
        default: "h-9 px-4.5",
        sm: "h-8 gap-1 px-3.5",
        xs: "h-7 gap-1 px-2.5 text-xs [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-11 px-6",
        icon: "size-9 p-0",
        "icon-sm": "size-8 p-0",
        "icon-xs": "size-7 p-0 [&_svg:not([class*='size-'])]:size-3.5",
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
