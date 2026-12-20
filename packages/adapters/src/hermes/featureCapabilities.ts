import type { HermesManagementCapabilities } from "./managementAdapter.js";

export function hermesCapabilitiesForVersion(version: string, platform = runtimePlatform()): HermesManagementCapabilities {
  const [major = 0, minor = 0] = version.split(".").map((part) => Number.parseInt(part, 10));
  const current = major > 0 || minor >= 19;
  const desktop = ["darwin", "win32", "linux"].includes(platform);
  const unsupportedReasons: Record<string, string> = {};
  if (!current) unsupportedReasons.management = "Hermes 0.19.0 or newer is required for the managed profile and Jobs API surfaces.";
  if (!desktop) unsupportedReasons.computer_use = "Hermes Computer Use requires macOS, Windows, or Linux.";
  unsupportedReasons.wake_word = "Hermes wake-word availability requires a successful host Gateway and local microphone probe.";
  unsupportedReasons.voice_mode = "Hermes voice availability requires a successful host Gateway, audio and transcription probe.";
  return {
    version,
    acp: current,
    profiles: current,
    jobsApi: current,
    jobsSurface: current ? "api-server" : "unavailable",
    wakeWord: false,
    voiceMode: false,
    computerUse: current && desktop,
    localModels: desktop,
    unsupportedReasons,
  };
}

function runtimePlatform(): string {
  if (typeof process !== "undefined" && typeof process.platform === "string") return process.platform;
  if (typeof navigator === "undefined") return "unknown";
  const value = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`;
  if (/mac|iphone|ipad/i.test(value)) return /iphone|ipad/i.test(value) ? "ios" : "darwin";
  if (/windows/i.test(value)) return "win32";
  if (/linux|android/i.test(value)) return /android/i.test(value) ? "android" : "linux";
  return "unknown";
}
