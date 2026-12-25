import { useMemo, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { FileActionsContext, type FileActions } from "@assistant/beautiful-ui/site/FileResults";
import type { DeviceFiles } from "@assistant/core/browser";

/** Lets file cards bring a file from the computer that has it. `computers` are the ones in reach, one per line. */
export function MobileFileActions({ files, computers, children }: { files: DeviceFiles | undefined; computers: string; children: ReactNode }) {
  const actions = useMemo<FileActions | null>(() => {
    if (!files) return null;
    const inReach = new Set(computers.split("\n"));
    return {
      where: (computer) => inReach.has(computer) ? "away" : undefined,
      preview: ({ deviceId, id }, request) => files.preview(deviceId, id, request),
      async bring({ deviceId, id }, progress) {
        const { transferId } = await files.fetch(deviceId, id, progress);
        return { folder: "the Files app, in the Avatar folder", open: () => invoke<void>("assistant_mobile_files_open", { transfer: transferId }) };
      },
    };
  }, [files, computers]);
  return <FileActionsContext.Provider value={actions}>{children}</FileActionsContext.Provider>;
}
