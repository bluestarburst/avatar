import type { ComponentProps } from "react";
import { cn } from "./lib/utils.js";

/*
 * Visual geometry follows t3code's switch (MIT, apps/web/src/components/ui/switch.tsx):
 * an 18×30px track with a 14px thumb. It stays a native checkbox with
 * role="switch" so forms, labels and `checked` keep platform semantics.
 */
export function Switch({ className, checked, onCheckedChange, onChange, ...props }: Omit<ComponentProps<"input">, "type"> & {
  onCheckedChange?(checked: boolean): void;
}) {
  return <input
    data-slot="switch"
    type="checkbox"
    role="switch"
    checked={checked}
    aria-checked={checked}
    onChange={event => { onChange?.(event); onCheckedChange?.(event.currentTarget.checked); }}
    className={cn(
      "relative inline-flex h-[18px] w-[30px] shrink-0 cursor-pointer appearance-none items-center rounded-full bg-input p-0.5 outline-none transition-colors duration-200",
      "before:pointer-events-none before:block before:size-3.5 before:rounded-full before:bg-white before:shadow-sm before:transition-transform before:duration-150 before:content-['']",
      "checked:bg-primary checked:before:translate-x-3 checked:before:bg-primary-foreground dark:bg-hover-strong dark:before:bg-muted-foreground dark:checked:bg-primary dark:checked:before:bg-primary-foreground",
      "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-60",
      className,
    )}
    {...props}
  />;
}
