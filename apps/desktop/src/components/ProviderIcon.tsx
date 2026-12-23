import { Bot, Cloud, Cpu, Feather, Layers, Plus, Server } from "lucide-react";
import { cn } from "../design/index.js";
import { BRAND_PATHS } from "./brandPaths.js";

/** Providers whose id is not the brand's name. */
const BRANDS: Record<string, string> = {
  "openai-api": "openai", "openai-codex": "openai", "assistant-gemini": "gemini", "assistant-cloudflare": "cloudflare",
};
const SYMBOLS = { strata: Layers, "avatar-llama": Bot, llamacpp: Feather, "add-engine": Plus };

/** A provider's own mark in the text colour, or a plain symbol for one without a mark. */
export function ProviderIcon({ provider, kind, className }: { provider: string; kind: "local" | "cloud" | string; className?: string }) {
  const id = provider.toLowerCase();
  const path = BRAND_PATHS[BRANDS[id] ?? id];
  const size = cn("size-4.5", className);
  if (path) return <svg viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" clipRule="evenodd" aria-hidden="true" className={size}><path d={path} /></svg>;
  const Symbol = SYMBOLS[id as keyof typeof SYMBOLS] ?? (id.startsWith("custom") ? Server : kind === "local" ? Cpu : Cloud);
  return <Symbol aria-hidden="true" strokeWidth={1.5} className={size} />;
}
