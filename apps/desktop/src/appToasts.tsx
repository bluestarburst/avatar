import { Toast } from "@heroui/react/toast";

/**
 * One toast queue per window, so setup and device toasts stack in a single
 * bottom-right region instead of overlapping in two.
 */
export const appToastQueue = new Toast.Queue({ maxVisibleToasts: 3 });

/** Render once per window (NativeSetupNotice is mounted once in each). */
export function AppToastRegion() {
  return <Toast.Provider queue={appToastQueue} maxVisibleToasts={3} placement="bottom end" width="min(360px, calc(100vw - 32px))" />;
}
