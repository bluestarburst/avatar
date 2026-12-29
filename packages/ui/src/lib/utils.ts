import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// Registers our own steps so tailwind-merge treats them as font sizes, not colors.
const twMerge = extendTailwindMerge({ extend: { theme: { text: ["2xs", "display"] } } });

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
