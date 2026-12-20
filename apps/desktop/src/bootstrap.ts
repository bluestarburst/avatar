import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "./design/desktop.css";
import { invoke } from "@tauri-apps/api/core";
import { initializeAppearance } from "./appearance.js";

initializeAppearance();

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
        void invoke("assistant_desktop_e2e_event", { event }).catch(() => undefined);
      }
    };
  }
}

function reportFrontendFailure(error: unknown): void {
  if (import.meta.env.VITE_ASSISTANT_E2E !== "1") return;
  const message = error instanceof Error
    ? `${error.name}: ${error.message}\n${error.stack ?? ""}`
    : String(error);
  const event = JSON.stringify({
    kind: "frontend-fatal",
    ts: new Date().toISOString(),
    message,
  });
  void invoke("assistant_desktop_e2e_event", { event }).catch(() => undefined);
}

window.addEventListener("error", (event) => {
  reportFrontendFailure(event.error ?? event.message);
});
window.addEventListener("unhandledrejection", (event) => {
  reportFrontendFailure(event.reason);
});

void import("./avatarPresentationHost.js")
  .then(async ({ observePersonaPresentation }) => {
    const { mountDesktopApp } = await import("./desktopEntry.js");
    return mountDesktopApp(document.querySelector<HTMLDivElement>("#app"), { onPersonaPresentation: observePersonaPresentation });
  })
  .catch(reportFrontendFailure);
