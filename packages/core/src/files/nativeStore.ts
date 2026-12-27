import type { FileStore, SavedFile } from "./deviceFiles.js";

type NativeInvoke = <T>(command: string, args?: Record<string, unknown> | Uint8Array, options?: { headers: Record<string, string> }) => Promise<T>;

/** Files go to disk piece by piece; the app's Rust side checks the SHA-256 and gives them a free name. */
export function nativeFileStore(invoke: NativeInvoke, commands: { receive: string; write: string }): FileStore {
  const step = <T>(transfer: string, step: Record<string, unknown>) => invoke<T>(commands.receive, { transfer, step });
  return {
    begin: (transferId, offer) => step<number>(transferId, { type: "begin", offer }),
    write: (transferId, bytes) => invoke<void>(commands.write, bytes, { headers: { transfer: transferId } }),
    checkpoint: (transferId) => step<void>(transferId, { type: "checkpoint" }),
    finish: (transferId) => step<Omit<SavedFile, "transferId">>(transferId, { type: "finish" }),
    pause: (transferId) => step<void>(transferId, { type: "pause" }),
  };
}
