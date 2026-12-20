import { Button as AppButton } from "@assistant/ui";

import { ButtonHTMLAttributes } from "react";
import { cva, type VariantProps } from "class-variance-authority";

/* Compatibility names for older visual primitives; HeroUI owns their styles. */
export const buttonVariants = cva("button", {
  variants: {
    variant: { primary: "button--primary", secondary: "button--secondary", ghost: "button--ghost", accent: "button--primary", success: "button--primary", quiet: "button--ghost" },
    size: { xs: "button--sm", sm: "button--sm", md: "button--md" },
  },
  defaultVariants: { variant: "secondary", size: "md" },
});

export type ButtonVariant = NonNullable<VariantProps<typeof buttonVariants>["variant"]>;

export function Button({
  variant,
  size,
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & VariantProps<typeof buttonVariants>) {
  return <AppButton variant={variant === "accent" || variant === "primary" || variant === "success" ? "default" : variant === "quiet" || variant === "ghost" ? "ghost" : "secondary"} size={size === "xs" || size === "sm" ? "sm" : "default"} className={className} {...props} />;
}
