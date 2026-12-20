import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "./mobile.css";
import { initializeAppearance } from "@assistant/ui";
import { invoke } from "@tauri-apps/api/core";
import { deviceDebugErrorCode, emitDeviceDebugEvent } from "./deviceDebug.js";

initializeAppearance();

emitDeviceDebugEvent("app-mounted", { webOrigin: window.location.origin });

// This is a metadata-only probe for physical iOS debugging. It verifies that
// the registered OpenRTC plugin command is reachable; it neither starts nor
// retries an OpenRTC lifecycle transition.
if (import.meta.env.VITE_ASSISTANT_DEVICE_DEBUG === "1") {
  void invoke("plugin:openrtc-tauri-plugin|rtc_native_status")
    .then(() => emitDeviceDebugEvent("conversation-trace", { traceKind: "native-status-ok" }))
    .catch((error) => emitDeviceDebugEvent("conversation-trace", {
      traceKind: "native-status-failed",
      errorCode: deviceDebugErrorCode(error),
    }));
}

if (import.meta.env.VITE_ASSISTANT_E2E === "1") {
  for (const level of ["info", "warn", "error"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      original(...args);
      const label = String(args[0] ?? "");
      if (
        label.includes("[NativeIpcBridge][incoming-application-stream]")
        || label.includes("[Client][INCOMING]")
      ) {
        const event = JSON.stringify({
          kind: "openrtc-stream-trace",
          ts: new Date().toISOString(),
          level,
          args,
        });
        void invoke("assistant_mobile_e2e_event", { event }).catch(() => undefined);
      }
    };
  }
}

function reportFrontendFailure(error: unknown): void {
  emitDeviceDebugEvent("mesh-start-failed", {
    errorCode: deviceDebugErrorCode(error),
  });
  if (import.meta.env.VITE_ASSISTANT_E2E !== "1") return;
  const message = error instanceof Error
    ? `${error.name}: ${error.message}\n${error.stack ?? ""}`
    : String(error);
  const event = JSON.stringify({
    kind: "frontend-fatal",
    ts: new Date().toISOString(),
    message,
  });
  void invoke("assistant_mobile_e2e_event", { event }).catch(() => undefined);
}

window.addEventListener("error", (event) => {
  reportFrontendFailure(event.error ?? event.message);
});
window.addEventListener("unhandledrejection", (event) => {
  reportFrontendFailure(event.reason);
});

void import("./ui.js").catch(reportFrontendFailure);
