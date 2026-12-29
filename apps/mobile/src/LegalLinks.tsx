import type { MouseEvent } from "react";
import { invoke } from "@tauri-apps/api/core";

const SITE = "https://avatar.openrtc.app";
const LINKS = [["Privacy", "/privacy/"], ["Terms", "/terms/"], ["Support", "/support/"]] as const;

/** iOS opens these in Safari's in-app view. Elsewhere they are ordinary links. */
function openInApp(event: MouseEvent<HTMLAnchorElement>, url: string): void {
  if (!("__TAURI_INTERNALS__" in window)) return;
  event.preventDefault();
  void invoke<string>("assistant_mobile_platform")
    .then((platform) => invoke(`plugin:in-app-browser|${platform === "ios" ? "open_safari" : "open_chrome"}`, { payload: { url } }))
    .catch(() => undefined);
}

export function LegalLinks() {
  return <nav aria-label="Legal and support" className="flex flex-wrap gap-x-5 text-sm text-muted-foreground">
    {LINKS.map(([label, path]) => <a key={path} href={SITE + path} target="_blank" rel="noreferrer"
      className="inline-flex min-h-11 items-center underline underline-offset-4" onClick={(event) => openInApp(event, SITE + path)}>{label}</a>)}
  </nav>;
}
