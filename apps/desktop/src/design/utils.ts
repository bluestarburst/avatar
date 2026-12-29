import { cx, type CxOptions } from "class-variance-authority";
import { extendTailwindMerge } from "tailwind-merge";

// Registers our own steps so tailwind-merge treats them as font sizes, not colors.
const twMerge = extendTailwindMerge({ extend: { theme: { text: ["2xs", "display"] } } });

export function cn(...inputs: CxOptions) {
  return twMerge(cx(inputs));
}
