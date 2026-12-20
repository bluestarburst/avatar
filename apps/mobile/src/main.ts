export type MobileBackgroundMode = "foreground" | "finite-background-task" | "system-scheduled";

export interface MobileCapability {
  id: string;
  backgroundMode: MobileBackgroundMode;
  thinCompanionOnly: boolean;
}

export const mobileCapabilities: MobileCapability[] = [
  { id: "pairing.approve", backgroundMode: "foreground", thinCompanionOnly: true },
  { id: "notification.create", backgroundMode: "finite-background-task", thinCompanionOnly: true },
  { id: "presence.publish", backgroundMode: "system-scheduled", thinCompanionOnly: true },
  { id: "share.intent", backgroundMode: "foreground", thinCompanionOnly: true },
  { id: "hook.emit.lightweight", backgroundMode: "finite-background-task", thinCompanionOnly: true }
];

export function supportsAlwaysOnDaemon(): false {
  return false;
}

export * from "./browserMeshChat.js";
