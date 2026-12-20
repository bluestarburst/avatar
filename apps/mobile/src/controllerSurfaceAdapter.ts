import type {
  ControllerSurface,
  ControllerSurfaceSnapshot,
} from "@assistant/core/browser";
import type { MobileBrowserMeshChat } from "./browserMeshChat.js";

/**
 * Narrow adapter so shared shells can read enrollment/chat readiness without
 * importing MobileBrowserMeshChat internals.
 */
export function createMobileControllerSurface(
  mesh: MobileBrowserMeshChat | null,
  extras: {
    chatReady: boolean;
    hasMessages: boolean;
  },
): ControllerSurface {
  return {
    getSnapshot(): ControllerSurfaceSnapshot {
      if (!mesh) {
        return {
          platform: "mobile",
          canHostConversations: false,
          enrollmentStatus: "unenrolled",
          chatReady: false,
          hasMessages: extras.hasMessages,
        };
      }
      const snap = mesh.getSnapshot();
      return {
        platform: "mobile",
        canHostConversations: false,
        enrolledHostDeviceId: snap.enrolledHostDeviceId,
        enrollmentStatus: snap.enrollmentStatus,
        connectionMessage: snap.connectionMessage,
        chatReady: extras.chatReady,
        hasMessages: extras.hasMessages,
      };
    },
    subscribe(listener) {
      return mesh?.subscribe(listener) ?? (() => undefined);
    },
    async sendPrompt(text) {
      if (!mesh) throw new Error("Connect to your Avatar host first.");
      await mesh.sendConversationPrompt(text);
    },
  };
}
