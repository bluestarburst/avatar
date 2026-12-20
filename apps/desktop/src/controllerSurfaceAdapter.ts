import type {
  ControllerSurface,
  ControllerSurfaceSnapshot,
} from "@assistant/core/browser";

/**
 * Narrow desktop adapter for shared controller shells. Host Hermes lifecycle
 * stays behind meshHost; this only exposes enrollment/chat readiness.
 */
export function createDesktopControllerSurface(input: {
  subscribed: (listener: () => void) => () => void;
  enrolledHostDeviceId?: string;
  enrollmentStatus: ControllerSurfaceSnapshot["enrollmentStatus"];
  connectionMessage?: string;
  chatReady: boolean;
  hasMessages: boolean;
  sendPrompt(text: string): Promise<void>;
  cancelPrompt?(): void | Promise<void>;
}): ControllerSurface {
  return {
    getSnapshot(): ControllerSurfaceSnapshot {
      return {
        platform: "desktop",
        canHostConversations: true,
        enrolledHostDeviceId: input.enrolledHostDeviceId,
        enrollmentStatus: input.enrollmentStatus,
        connectionMessage: input.connectionMessage,
        chatReady: input.chatReady,
        hasMessages: input.hasMessages,
      };
    },
    subscribe: input.subscribed,
    sendPrompt: input.sendPrompt,
    cancelPrompt: input.cancelPrompt,
  };
}
