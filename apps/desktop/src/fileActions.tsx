import { useMemo, type ReactNode } from "react";
import { FileActionsContext, type FileActions } from "@assistant/beautiful-ui/site/FileResults";
import type { DeviceFiles } from "@assistant/core/browser";
import { openReceivedFile } from "./deviceFiles.js";
import { openFoundFile, previewFoundFile } from "./tauriBridge.js";

/** Lets file cards preview and open the files found here, and bring the ones found on other computers. */
export function DesktopFileActions({ deviceId, reachable, files, children }: {
  deviceId: string | undefined; reachable: string; files: DeviceFiles; children: ReactNode;
}) {
  const actions = useMemo<FileActions>(() => {
    const away = new Set(reachable.split("\n"));
    return {
      where: (computer) => computer === deviceId ? "here" : away.has(computer) ? "away" : undefined,
      preview: ({ deviceId: computer, id }, request) => computer === deviceId ? previewFoundFile(id, request) : files.preview(computer, id, request),
      open: ({ id }) => openFoundFile(id, false),
      showInFolder: ({ id }) => openFoundFile(id, true),
      async bring({ deviceId: computer, id }, progress) {
        const { folder, transferId } = await files.fetch(computer, id, progress);
        return { folder, open: () => openReceivedFile(transferId, false), showInFolder: () => openReceivedFile(transferId, true) };
      },
    };
  }, [deviceId, reachable, files]);
  return <FileActionsContext.Provider value={actions}>{children}</FileActionsContext.Provider>;
}
