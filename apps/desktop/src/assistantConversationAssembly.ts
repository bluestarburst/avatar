import type { AssistantPresentation } from "@assistant/core/presentation";
import { ConversationHostService, type ConversationHostServiceOptions } from "./conversationHostService.js";
import { ConversationWorkspaceHostProtocol, type ConversationWorkspaceHostProtocolOptions } from "./conversationWorkspaceHostProtocol.js";
import { DesktopConversationWorkspaceController, type DesktopConversationWorkspaceControllerOptions } from "./desktopConversationWorkspaceController.js";
import { traceStreamDelta } from "./dispatchTrace.js";
import { createDesktopAssistantPresentation, type PresentationVoiceSource } from "./assistantPresentation.js";

export interface AssistantConversationAssemblyOptions {
  accountId?: string;
  service: ConversationHostServiceOptions;
  protocol: Omit<ConversationWorkspaceHostProtocolOptions, "service">;
  readLog: DesktopConversationWorkspaceControllerOptions["readLog"];
  voiceProjection?: PresentationVoiceSource;
}

export interface AssistantConversationAssembly {
  service: ConversationHostService;
  protocol: ConversationWorkspaceHostProtocol;
  controller: DesktopConversationWorkspaceController;
  presentation: AssistantPresentation;
  /** Only the shell owner calls dispose; presentation consumers only unsubscribe. */
  dispose(): Promise<void>;
}

/** The existing desktop conversation assembly. Auth/mesh/harness creation stays with the shell. */
export async function createAssistantConversationAssembly(
  options: AssistantConversationAssemblyOptions,
): Promise<AssistantConversationAssembly> {
  if (options.service.hostDeviceId !== options.protocol.hostIdentity.deviceId) {
    throw new Error("Conversation assembly identity does not match the host.");
  }
  const service = new ConversationHostService(options.service);
  try {
    // Keep baseline order: recover host state before initializing protocol/local projection.
    await service.initialize();
    const controller = new DesktopConversationWorkspaceController({
      hostDeviceId: options.service.hostDeviceId,
      accountId: options.accountId,
      readLog: options.readLog,
      service,
    });
    const protocol = new ConversationWorkspaceHostProtocol({
      ...options.protocol,
      service,
      onPeerStreamDelta: (delta) => {
        traceStreamDelta("stream.receive", delta);
        controller.applyStreamDelta(delta);
        // The store the transcript renders from now holds the delta.
        traceStreamDelta("stream.render", delta);
        options.protocol.onPeerStreamDelta?.(delta);
      },
    });
    await controller.initialize();
    const flushDrafts = () => controller.flushDrafts();
    const flushWhenHidden = () => {
      if (document.visibilityState === "hidden") flushDrafts();
    };
    globalThis.window?.addEventListener("pagehide", flushDrafts);
    globalThis.document?.addEventListener("visibilitychange", flushWhenHidden);
    let disposal: Promise<void> | undefined;
    return {
      service, protocol, controller,
      presentation: createDesktopAssistantPresentation(controller, options.voiceProjection),
      dispose() {
        globalThis.window?.removeEventListener("pagehide", flushDrafts);
        globalThis.document?.removeEventListener("visibilitychange", flushWhenHidden);
        flushDrafts();
        return disposal ??= service.dispose();
      },
    };
  } catch (error) {
    // A failed projection bootstrap must not leave a recovered run/harness owner behind.
    await service.dispose().catch(() => undefined);
    throw error;
  }
}
