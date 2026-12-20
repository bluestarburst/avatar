import { cx, type CxOptions } from "class-variance-authority";
import { extendTailwindMerge } from "tailwind-merge";

// Registers the 11px step so tailwind-merge treats text-2xs as a font size, not a color.
const twMerge = extendTailwindMerge({ extend: { theme: { text: ["2xs"] } } });

export function cn(...inputs: CxOptions) {
  return twMerge(cx(inputs));
}
