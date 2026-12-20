/**
 * Narrow port both desktop (host) and mobile/web (client) adapters satisfy for
 * shared chat/settings shells. Apps keep Hermes/host or enrollment details
 * behind these methods; UI must not import app-local mesh classes.
 */
export type ControllerPlatform = "desktop" | "mobile" | "web";

export type ControllerEnrollmentStatus = "unenrolled" | "enrolling" | "enrolled" | "error";

export interface ControllerSurfaceSnapshot {
  platform: ControllerPlatform;
  /** True when this device can answer chat as a Hermes conversation host. */
  canHostConversations: boolean;
  enrolledHostDeviceId?: string;
  enrollmentStatus: ControllerEnrollmentStatus;
  connectionMessage?: string;
  chatReady: boolean;
  hasMessages: boolean;
}

export interface ControllerSurface {
  getSnapshot(): ControllerSurfaceSnapshot;
  subscribe(listener: () => void): () => void;
  sendPrompt(text: string): Promise<void>;
  cancelPrompt?(): Promise<void> | void;
}
