import { AlertDialog as AlertDialogPrimitive } from "@base-ui/react/alert-dialog";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { X } from "lucide-react";
import type { ComponentProps } from "react";
import { Button } from "./button.js";
import { cn } from "./utils.js";

/*
 * Dialog adapted from t3code's coss-ui dialog (MIT,
 * apps/web/src/components/ui/dialog.tsx) on Base UI: centered 16px-radius
 * card, 24px padding, a quiet footer band and one top-right close button.
 */
export const Dialog = DialogPrimitive.Root;
export const DialogClose = DialogPrimitive.Close;

const backdropClass = "fixed inset-0 z-50 bg-(--ds-backdrop) transition-opacity duration-200 data-[starting-style]:opacity-0 data-[ending-style]:opacity-0";
const popupClass = "pointer-events-auto relative flex max-h-[calc(100dvh-2rem)] w-full min-w-0 flex-col overflow-hidden rounded-2xl bg-popover text-popover-foreground shadow-popover outline-none transition-[scale,opacity] duration-200 data-[starting-style]:scale-[0.98] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.98] data-[ending-style]:opacity-0";
const popupWidth = (size: "sm" | "md" | "lg") => size === "sm" ? "max-w-sm" : size === "lg" ? "max-w-2xl" : "max-w-lg";

export function DialogPopup({ className, children, size = "md", closeLabel = "Close", showCloseButton = true, ...props }: DialogPrimitive.Popup.Props & {
  size?: "sm" | "md" | "lg";
  closeLabel?: string;
  showCloseButton?: boolean;
}) {
  return <DialogPrimitive.Portal>
    <DialogPrimitive.Backdrop className={backdropClass} />
    <div className="pointer-events-none fixed inset-0 z-50 grid place-items-center p-4">
      <DialogPrimitive.Popup data-slot="dialog-popup" className={cn(popupClass, popupWidth(size), className)} {...props}>
        {children}
        {showCloseButton ? <DialogPrimitive.Close render={<Button variant="ghost-muted" size="icon-sm" aria-label={closeLabel} className="absolute end-3 top-3" />}>
          <X aria-hidden="true" />
        </DialogPrimitive.Close> : null}
      </DialogPrimitive.Popup>
    </div>
  </DialogPrimitive.Portal>;
}

/** A confirmation that must be answered: no outside dismissal and no close button. */
export const AlertDialog = AlertDialogPrimitive.Root;

export function AlertDialogPopup({ className, size = "sm", ...props }: AlertDialogPrimitive.Popup.Props & { size?: "sm" | "md" | "lg" }) {
  return <AlertDialogPrimitive.Portal>
    <AlertDialogPrimitive.Backdrop className={backdropClass} />
    <div className="pointer-events-none fixed inset-0 z-50 grid place-items-center p-4">
      <AlertDialogPrimitive.Popup data-slot="dialog-popup" className={cn(popupClass, popupWidth(size), className)} {...props} />
    </div>
  </AlertDialogPrimitive.Portal>;
}

export function DialogHeader({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="dialog-header" className={cn("grid gap-1 px-6 pt-5 pb-4 pe-12", className)} {...props} />;
}

export function DialogTitle({ className, ...props }: DialogPrimitive.Title.Props) {
  return <DialogPrimitive.Title data-slot="dialog-title" className={cn("text-base font-semibold leading-6 text-foreground [overflow-wrap:anywhere]", className)} {...props} />;
}

export function DialogDescription({ className, ...props }: DialogPrimitive.Description.Props) {
  return <DialogPrimitive.Description data-slot="dialog-description" className={cn("text-sm text-muted-foreground", className)} {...props} />;
}

export function DialogBody({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="dialog-body" className={cn("grid min-h-0 gap-4 overflow-y-auto px-6 pb-5 text-sm", className)} {...props} />;
}

export function DialogFooter({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="dialog-footer" className={cn("flex flex-wrap items-center justify-end gap-2 border-t border-border bg-secondary px-6 py-3", className)} {...props} />;
}
