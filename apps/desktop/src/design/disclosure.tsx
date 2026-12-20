import { Collapsible } from "@base-ui/react/collapsible";
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { buttonVariants } from "./button.js";
import { cn } from "./utils.js";

/*
 * Disclosure on Base UI's Collapsible, in the same family as t3code's coss-ui
 * collapsible: a ghost-muted button trigger with a right chevron that turns
 * down when open. The panel stays mounted while closed, as a native details
 * element did, so what it loads is not lost by closing it.
 */
export function Disclosure({ title, children, defaultOpen, open, onOpenChange, keepMounted = true, className, panelClassName }: {
  title: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?(open: boolean): void;
  keepMounted?: boolean;
  className?: string;
  panelClassName?: string;
}) {
  return <Collapsible.Root data-slot="disclosure" defaultOpen={defaultOpen} open={open}
    onOpenChange={next => onOpenChange?.(next)} className={cn("grid min-w-0 gap-2", className)}>
    <Collapsible.Trigger data-slot="disclosure-trigger" className={cn(buttonVariants({ variant: "ghost-muted", size: "sm" }),
      "group -mx-2 justify-start self-start data-[panel-open]:text-foreground")}>
      <ChevronRight aria-hidden="true" className="transition-transform duration-150 group-data-[panel-open]:rotate-90 motion-reduce:transition-none" />
      {title}
    </Collapsible.Trigger>
    <Collapsible.Panel data-slot="disclosure-panel" keepMounted={keepMounted} className={cn("grid min-w-0 gap-3", panelClassName)}>
      {children}
    </Collapsible.Panel>
  </Collapsible.Root>;
}
