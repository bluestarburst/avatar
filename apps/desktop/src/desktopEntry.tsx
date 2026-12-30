import type { Root } from "react-dom/client";
import { DesktopApp, type DesktopAppProps } from "./ui.js";
import { mountDesktopAuthenticatedSurface } from "./desktopAuthEntry.js";

/** Explicit baseline entry; the shared auth composition mounts one desktop owner. */
export function mountDesktopApp(
  app: HTMLElement | null,
  props: Pick<DesktopAppProps, "renderPresentation" | "onPersonaPresentation" | "observeOwner" | "meshConnectionPolicy" | "observeMeshTransport" | "runtimePreparation"> = {},
): Promise<Root | undefined> {
  return mountDesktopAuthenticatedSurface(app, (session, accountControl, authActions) => (
    <DesktopApp {...props} authSession={session} accountControl={accountControl} authActions={authActions} />
  ), { renderLocal: (accountControl, authActions) => <DesktopApp {...props} authSession={null} accountControl={accountControl} authActions={authActions} /> });
}

export type { DesktopPresentationContext } from "./assistantPresentation.js";
