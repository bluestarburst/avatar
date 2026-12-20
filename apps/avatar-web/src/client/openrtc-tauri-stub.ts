/** Web builds have no Tauri IPC bridge. */
export function createBridge(): never {
  throw new Error(
    "openrtc-tauri is unavailable in the Avatar web controller. Use the browser WASM runtime.",
  );
}
