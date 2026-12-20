/** True only inside a Tauri shell. Browser/web builds must use web alternatives. */
export function isNativeShell(): boolean {
  return typeof globalThis !== "undefined" && "__TAURI_INTERNALS__" in globalThis;
}
