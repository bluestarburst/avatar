import { useMemo, type ReactNode } from "react";
import { FileActionsContext, type FileActions } from "@assistant/beautiful-ui/site/FileResults";
import { openFoundFile, previewFoundFile } from "./tauriBridge.js";

/** Lets file cards preview and open the files found on this computer. */
export function DesktopFileActions({ deviceId, children }: { deviceId: string | undefined; children: ReactNode }) {
  const actions = useMemo<FileActions>(() => ({
    available: (computer) => computer === deviceId,
    preview: ({ id }, request) => previewFoundFile(id, request),
    open: ({ id }) => openFoundFile(id, false),
    showInFolder: ({ id }) => openFoundFile(id, true),
  }), [deviceId]);
  return <FileActionsContext.Provider value={actions}>{children}</FileActionsContext.Provider>;
}
