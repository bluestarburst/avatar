/*
 * Shared surface utility strings for controls and floating overlays, adapted
 * from t3code's coss-ui primitives (MIT, apps/web/src/components/ui).
 */
export const controlSurface =
  "rounded-full border border-transparent bg-field text-sm text-foreground outline-none transition-[border-color,box-shadow] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/20 aria-invalid:border-destructive/60 disabled:cursor-not-allowed disabled:opacity-60 read-only:text-muted-foreground";

export const floatingSurface =
  "rounded-[18px] bg-popover text-popover-foreground shadow-popover outline-none origin-(--transform-origin) transition-[scale,opacity] duration-150 data-[starting-style]:scale-[0.98] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.98] data-[ending-style]:opacity-0";
