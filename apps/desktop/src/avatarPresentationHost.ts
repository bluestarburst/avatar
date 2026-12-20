import { getCurrentWindow } from "@tauri-apps/api/window";
import { hostPersonaPresentation, type AssistantPresentation } from "@assistant/core/presentation";
import type { DesktopPresentationContext } from "./assistantPresentation.js";
import { createPresentationFrontendPort } from "./presentationFrontendBridge.js";

/**
 * Hosts the persona presentation for the Avatar mode overlay window. The host
 * only answers that window; with Avatar mode off nothing connects, so it is idle.
 */
let revision = 0, queue = Promise.resolve(), stop: (() => Promise<void>) | undefined;
export function observePersonaPresentation(presentation: AssistantPresentation | null, context: DesktopPresentationContext): void {
  const current = ++revision;
  queue = queue.then(async () => {
    await stop?.(); stop = undefined;
    if (!presentation || current !== revision) return;
    const release = await hostPersonaPresentation(createPresentationFrontendPort("host"), presentation, {
      generation: crypto.randomUUID(),
      navigate(target) {
        if (target === "chat") context.navigation.openChat();
        else if (target === "permissions") context.navigation.openPermissions();
        else context.navigation.openApproval();
        void getCurrentWindow().show().then(() => getCurrentWindow().setFocus());
      },
    });
    if (current !== revision) await release(); else stop = release;
  }).catch(() => undefined);
}
