import type { ComponentProps } from "react";
import { cn } from "./lib/utils.js";

/*
 * A 44×26px track with a 20px thumb, the same as OpenRTC Proxy. It stays a native checkbox with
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
      "relative inline-flex h-[26px] w-11 shrink-0 cursor-pointer appearance-none items-center rounded-full bg-off p-[3px] outline-none transition-colors duration-200",
      "before:pointer-events-none before:block before:size-5 before:rounded-full before:bg-white before:shadow-sm before:transition-transform before:duration-200 before:content-['']",
      "checked:bg-primary checked:before:translate-x-[18px] checked:before:bg-primary-foreground",
      "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-60",
      className,
    )}
    {...props}
  />;
}
