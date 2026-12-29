import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import { Check, ChevronRight } from "lucide-react";
import { cloneElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { floatingSurface } from "@assistant/ui";
import { cn } from "./utils.js";

/*
 * Popover, menu and tooltip adapted from t3code's coss-ui primitives (MIT,
 * apps/web/src/components/ui/{popover,menu,tooltip}.tsx) on Base UI. One
 * opaque floating surface: popover color, 18px radius and the popover shadow.
 */
export { floatingSurface };

const menuRow =
  "flex min-h-9 cursor-pointer select-none items-center gap-2.5 rounded-lg px-3 py-1.5 text-sm text-foreground outline-none data-[highlighted]:bg-hover data-[disabled]:pointer-events-none data-[disabled]:opacity-60 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground";

type Placement = {
  side?: PopoverPrimitive.Positioner.Props["side"];
  align?: PopoverPrimitive.Positioner.Props["align"];
  sideOffset?: number;
  alignOffset?: number;
};

export const Popover = PopoverPrimitive.Root;
export const PopoverTrigger = PopoverPrimitive.Trigger;
export const PopoverClose = PopoverPrimitive.Close;

export function PopoverPopup({ className, children, side = "bottom", align = "center", sideOffset = 4, alignOffset = 0, padding = "default", ...props }: PopoverPrimitive.Popup.Props & Placement & {
  padding?: "default" | "compact" | "none";
}) {
  return <PopoverPrimitive.Portal>
    <PopoverPrimitive.Positioner className="z-50" side={side} align={align} sideOffset={sideOffset} alignOffset={alignOffset}>
      <PopoverPrimitive.Popup data-slot="popover-popup" className={cn(floatingSurface,
        "max-h-(--available-height) max-w-[min(24rem,var(--available-width))] overflow-y-auto",
        padding === "default" ? "p-4" : padding === "compact" ? "p-1.5" : "p-0", className)} {...props}>
        {children}
      </PopoverPrimitive.Popup>
    </PopoverPrimitive.Positioner>
  </PopoverPrimitive.Portal>;
}

export function PopoverTitle({ className, ...props }: PopoverPrimitive.Title.Props) {
  return <PopoverPrimitive.Title className={cn("text-sm font-semibold leading-5", className)} {...props} />;
}

export function PopoverDescription({ className, ...props }: PopoverPrimitive.Description.Props) {
  return <PopoverPrimitive.Description className={cn("text-xs text-muted-foreground", className)} {...props} />;
}

export const Menu = MenuPrimitive.Root;
export const MenuTrigger = MenuPrimitive.Trigger;
export const MenuGroup = MenuPrimitive.Group;
export const MenuRadioGroup = MenuPrimitive.RadioGroup;
export const MenuSub = MenuPrimitive.SubmenuRoot;

export function MenuPopup({ className, children, side = "bottom", align = "start", sideOffset = 4, alignOffset = 0, ...props }: MenuPrimitive.Popup.Props & Placement) {
  return <MenuPrimitive.Portal>
    <MenuPrimitive.Positioner className="z-50" side={side} align={align} sideOffset={sideOffset} alignOffset={alignOffset}>
      <MenuPrimitive.Popup data-slot="menu-popup" className={cn(floatingSurface, "min-w-40 max-w-[calc(100vw-2rem)]", className)} {...props}>
        <div className="max-h-(--available-height) overflow-y-auto p-1.5">{children}</div>
      </MenuPrimitive.Popup>
    </MenuPrimitive.Positioner>
  </MenuPrimitive.Portal>;
}

export function MenuItem({ className, variant = "default", ...props }: MenuPrimitive.Item.Props & { variant?: "default" | "destructive" }) {
  return <MenuPrimitive.Item data-slot="menu-item" data-variant={variant}
    className={cn(menuRow, variant === "destructive" && "text-destructive-foreground [&_svg:not([class*='text-'])]:text-current", className)} {...props} />;
}

export function MenuCheckboxItem({ className, children, ...props }: MenuPrimitive.CheckboxItem.Props) {
  return <MenuPrimitive.CheckboxItem data-slot="menu-checkbox-item" className={cn(menuRow, "ps-9 relative", className)} {...props}>
    <MenuPrimitive.CheckboxItemIndicator className="absolute start-3 inline-flex"><Check className="size-3.5" /></MenuPrimitive.CheckboxItemIndicator>
    {children}
  </MenuPrimitive.CheckboxItem>;
}

export function MenuRadioItem({ className, children, ...props }: MenuPrimitive.RadioItem.Props) {
  return <MenuPrimitive.RadioItem data-slot="menu-radio-item" className={cn(menuRow, "data-[checked]:font-medium", className)} {...props}>
    <span className="min-w-0 flex-1">{children}</span>
    <MenuPrimitive.RadioItemIndicator className="inline-flex"><Check className="size-3.5" /></MenuPrimitive.RadioItemIndicator>
  </MenuPrimitive.RadioItem>;
}

export function MenuGroupLabel({ className, ...props }: MenuPrimitive.GroupLabel.Props) {
  return <MenuPrimitive.GroupLabel className={cn("px-3 py-1.5 text-xs font-medium text-muted-foreground", className)} {...props} />;
}

export function MenuSeparator({ className, ...props }: ComponentProps<"div">) {
  return <div role="separator" className={cn("mx-2 my-1 h-px bg-border", className)} {...props} />;
}

export function MenuSubTrigger({ className, children, ...props }: MenuPrimitive.SubmenuTrigger.Props) {
  return <MenuPrimitive.SubmenuTrigger className={cn(menuRow, "data-[popup-open]:bg-hover", className)} {...props}>
    {children}<ChevronRight className="ms-auto size-3.5" />
  </MenuPrimitive.SubmenuTrigger>;
}

export function MenuItemDetail({ className, ...props }: ComponentProps<"span">) {
  return <span className={cn("ms-auto shrink-0 ps-4 text-xs text-muted-foreground tabular-nums", className)} {...props} />;
}

export const TooltipProvider = TooltipPrimitive.Provider;

/** Wraps one trigger element and suppresses its native title. The label is 12px text on the popover surface. */
export function Tooltip({ label, children, side = "top", delay = 350 }: {
  label: ReactNode;
  children: ReactElement;
  side?: TooltipPrimitive.Positioner.Props["side"];
  delay?: number;
}) {
  return <TooltipPrimitive.Root>
    <TooltipPrimitive.Trigger delay={delay} render={cloneElement(children as ReactElement<{ title?: string }>, { title: "" })} />
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Positioner className="z-[60]" side={side} sideOffset={6}>
        <TooltipPrimitive.Popup data-slot="tooltip-popup" className={cn(floatingSurface, "max-w-72 rounded-xl px-3 py-1.5 text-xs leading-4 [overflow-wrap:anywhere]")}>
          {label}
        </TooltipPrimitive.Popup>
      </TooltipPrimitive.Positioner>
    </TooltipPrimitive.Portal>
  </TooltipPrimitive.Root>;
}
