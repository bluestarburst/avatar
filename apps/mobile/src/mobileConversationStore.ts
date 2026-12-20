import { invoke } from "@tauri-apps/api/core";
import {
  createNativeClientWorkspace,
  type NativeClientWorkspaceRequest,
  type NativeConversationWorkspaceIntent,
} from "@assistant/core/conversation";
import { isNativeShell } from "./nativeShell.js";

export type {
  NativeConversationWorkspaceLoadResult as MobileConversationWorkspaceLoadResult,
  NativeConversationWorkspaceStorageError as MobileConversationWorkspaceStorageError,
  NativeConversationWorkspaceSaveResult as MobileConversationWorkspaceSaveResult,
  NativeConversationWorkspaceIntent as MobileConversationWorkspaceIntent,
} from "@assistant/core/conversation";

/** Native shells use the Tauri command; the web controller uses IndexedDB. */
export function hasNativeMobileConversationWorkspaceStore(): boolean {
  return isNativeShell();
}

/** True when this controller can keep drafts/outbox across reloads (native or web). */
export function hasMobileConversationWorkspaceStore(): boolean {
  return isNativeShell() || typeof indexedDB !== "undefined";
}

const emptyIntent = (): NativeConversationWorkspaceIntent => ({
  activeConversationId: undefined,
  drafts: {},
  outbox: [],
});

let workspaceDb: Promise<IDBDatabase> | undefined;

function openWorkspaceDb(): Promise<IDBDatabase> {
  return workspaceDb ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("assistant-mobile-conversation-workspace", 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("intent")) db.createObjectStore("intent");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      workspaceDb = undefined;
      reject(new Error("Conversation workspace storage is unavailable."));
    };
    request.onblocked = () => {
      workspaceDb = undefined;
      reject(new Error("Conversation workspace storage is blocked."));
    };
  });
}

function intentKey(hostDeviceId: string, hostEpoch: string): string {
  return `${hostDeviceId}:${hostEpoch}`;
}

async function browserWorkspaceInvoke(
  request: NativeClientWorkspaceRequest,
): Promise<{ payload?: unknown } | null> {
  if (request.type === "initialize") {
    await openWorkspaceDb();
    return { payload: { ready: true } };
  }
  if (request.type === "load_client_workspace_state") {
    const db = await openWorkspaceDb();
    const key = intentKey(request.host_device_id, request.host_epoch);
    const intent = await new Promise<NativeConversationWorkspaceIntent | undefined>((resolve, reject) => {
      const tx = db.transaction("intent", "readonly");
      const get = tx.objectStore("intent").get(key);
      tx.oncomplete = () => resolve(get.result as NativeConversationWorkspaceIntent | undefined);
      tx.onerror = tx.onabort = () => reject(new Error("Could not load conversation workspace."));
    });
    return {
      payload: {
        status: intent ? "ready" : "empty",
        intent: intent ?? emptyIntent(),
      },
    };
  }
  if (request.type === "save_client_workspace_intent") {
    try {
      const db = await openWorkspaceDb();
      const key = intentKey(request.host_device_id, request.host_epoch);
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("intent", "readwrite");
        tx.objectStore("intent").put(request.intent, key);
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(new Error("Could not save conversation workspace."));
      });
      return { payload: { stored: true, intentStored: true } };
    } catch (error) {
      const quota = error instanceof DOMException && error.name === "QuotaExceededError";
      return {
        payload: {
          stored: false,
          intentStored: false,
          error: quota
            ? {
              code: "storage_full",
              message: "This browser is out of storage for conversation drafts.",
              recoverable: true,
            }
            : undefined,
        },
      };
    }
  }
  return null;
}

const workspace = createNativeClientWorkspace(async (request) => {
  if (isNativeShell()) {
    return invoke<{ payload?: unknown }>("assistant_mobile_conversation_workspace", { request });
  }
  if (typeof indexedDB === "undefined") return null;
  return browserWorkspaceInvoke(request);
});

export const initializeMobileConversationStore = workspace.initialize;
export const loadMobileConversationWorkspaceState = workspace.load;
export const saveMobileConversationWorkspaceIntent = workspace.saveIntent;
