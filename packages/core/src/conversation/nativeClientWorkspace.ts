import type {
  ConversationWorkspaceClientIntentSnapshot,
  ConversationWorkspaceControllerOptions,
} from "./workspaceClient.js";
import { InMemoryConversationWorkspaceClientStore } from "./workspaceClient.js";

/** The phone saves only what history cannot give back: selection, drafts and unconfirmed commands. */
export type NativeClientWorkspaceRequest =
  | { type: "initialize" }
  | { type: "load_client_workspace_state"; host_device_id: string; host_epoch: string }
  | {
    type: "save_client_workspace_intent";
    host_device_id: string;
    host_epoch: string;
    intent: NativeConversationWorkspaceIntent;
  };

interface NativeClientWorkspaceResponseMap {
  initialize: { ready: boolean };
  load_client_workspace_state: NativeConversationWorkspaceLoadResult;
  save_client_workspace_intent: NativeConversationWorkspaceSaveResult;
}

export type NativeConversationWorkspaceLoadResult = {
  status: "empty" | "ready";
  intent: NativeConversationWorkspaceIntent;
};

export type NativeConversationWorkspaceStorageError = {
  code: "storage_full";
  message: string;
  recoverable: true;
};

export type NativeConversationWorkspaceSaveResult = {
  stored: boolean;
  intentStored: boolean;
  error?: NativeConversationWorkspaceStorageError;
};

export type NativeConversationWorkspaceIntent = ConversationWorkspaceClientIntentSnapshot;

/** The host supplies its existing IPC command; this factory owns only request mapping. */
export type InvokeNativeClientWorkspace = (
  request: NativeClientWorkspaceRequest,
) => Promise<{ payload?: unknown } | null>;

export function createNativeClientWorkspace(invokeWorkspace: InvokeNativeClientWorkspace) {
  async function request<K extends keyof NativeClientWorkspaceResponseMap>(
    value: Extract<NativeClientWorkspaceRequest, { type: K }>,
  ): Promise<NativeClientWorkspaceResponseMap[K] | null> {
    const result = await invokeWorkspace(value);
    return (result?.payload ?? null) as NativeClientWorkspaceResponseMap[K] | null;
  }
  const workspace = {
    initialize: () => request({ type: "initialize" }),
    load: (hostDeviceId: string, hostEpoch: string) => request({
      type: "load_client_workspace_state", host_device_id: hostDeviceId, host_epoch: hostEpoch,
    }),
    saveIntent: (hostDeviceId: string, hostEpoch: string, intent: NativeConversationWorkspaceIntent) => request({
      type: "save_client_workspace_intent", host_device_id: hostDeviceId, host_epoch: hostEpoch, intent,
    }),
  };
  return {
    ...workspace,
    bind(hostDeviceId: string, hostEpoch: string) {
      if (!hostDeviceId || !hostEpoch) throw new Error("Native client workspace requires a host and epoch.");
      const controllerPersistence: Required<Pick<ConversationWorkspaceControllerOptions, "persistClientIntent">> = {
        persistClientIntent: async ({ intent }) => {
          const result = await workspace.saveIntent(hostDeviceId, hostEpoch, intent);
          if (result?.stored !== true) throw new Error("Conversation intent was not durably stored.");
        },
      };
      return {
        controllerPersistence,
        async hydrate() {
          const result = await workspace.load(hostDeviceId, hostEpoch);
          if (!result || !["empty", "ready"].includes(result.status)) {
            throw new Error("Native client workspace returned an unavailable or unknown state.");
          }
          return { loadResult: result, store: new InMemoryConversationWorkspaceClientStore(result.intent), controllerPersistence };
        },
      };
    },
  };
}
