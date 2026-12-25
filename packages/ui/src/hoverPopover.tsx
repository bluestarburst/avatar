import { Popover } from "@base-ui/react/popover";
import { useState, type ReactNode } from "react";
import { cn } from "./lib/utils.js";
import { floatingSurface } from "./surfaces.js";

/** Details behind a small mark: they open on hover, tap or keyboard, and may hold actions. */
export function HoverPopover({ label, trigger, triggerClassName, children }: {
  /** Spoken name of the mark. */
  label: string;
  trigger: ReactNode;
  triggerClassName?: string;
  children: ReactNode | ((close: () => void) => ReactNode);
}) {
  const [open, setOpen] = useState(false);
  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger openOnHover delay={100} closeDelay={150} aria-label={label} className={cn(
      "inline-flex shrink-0 cursor-pointer items-center justify-center rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/20",
      triggerClassName)}>{trigger}</Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner className="z-50" side="top" align="end" sideOffset={4} collisionPadding={12}>
        <Popover.Popup aria-label={label} className={cn(floatingSurface,
          "max-w-[min(20rem,var(--available-width))] p-3 text-sm [overflow-wrap:anywhere]")}>
          {typeof children === "function" ? children(() => setOpen(false)) : children}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}
