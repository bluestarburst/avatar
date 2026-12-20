import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrent, onOpenUrl } from "@tauri-apps/plugin-deep-link";
import { openUrl } from "@tauri-apps/plugin-opener";
import { getAppearanceTheme } from "./appearance.js";
import {
  ASSISTANT_AUTH_CALLBACK_SCHEME,
  AVATAR_AUTH_CALLBACK_SCHEME,
  createAssistantProviderAuthUrl,
  createAssistantProviderState,
  parseAssistantProviderCallbackUrl,
  resolveAssistantAuthBrokerOrigin,
  type AssistantAuthProvider,
  type AssistantProviderAuthBridge,
  type AssistantProviderAuthResult,
} from "@assistant/core/auth";

const configuredCallbackScheme = import.meta.env.VITE_ASSISTANT_AUTH_CALLBACK_SCHEME;
const CALLBACK_SCHEME = configuredCallbackScheme === ASSISTANT_AUTH_CALLBACK_SCHEME || configuredCallbackScheme === "openrtc-assistant-avatar"
  ? configuredCallbackScheme
  : AVATAR_AUTH_CALLBACK_SCHEME;
const PENDING_KEY = "assistant.oauth.desktop.pending.v1";
const CALLBACK_TIMEOUT_MS = 5 * 60_000;
const LOOPBACK_EVENT = "assistant-oauth-callback";
type CallbackServerStatus = { running: boolean; port: number | null };

export function createDesktopProviderAuthBridge(input: {
  projectId: string;
  configuredOrigin?: string;
}): AssistantProviderAuthBridge | undefined {
  if (!("__TAURI_INTERNALS__" in window)) return undefined;
  const brokerOrigin = resolveAssistantAuthBrokerOrigin(input);
  return {
    authenticate: async (provider) => {
      const state = createAssistantProviderState();
      sessionStorage.setItem(PENDING_KEY, JSON.stringify({ provider, state }));
      const waiter = createCallbackWaiter(provider, state);
      // Setup failures can occur before we await the callback promise.
      void waiter.promise.catch(() => undefined);
      let useLoopback = false;
      let unlisten: (() => void) | undefined;
      try {
        useLoopback = await invoke<boolean>("assistant_desktop_oauth_uses_loopback");
        if (useLoopback) {
          unlisten = await listen(LOOPBACK_EVENT, () => {
            void invoke<string | null>("assistant_desktop_take_oauth_callback")
              .then((callback) => { if (callback) waiter.receive(callback); })
              .catch((error) => waiter.fail(error));
          });
        } else {
          unlisten = await onOpenUrl((urls) => {
            const callback = urls.find((url) => isAuthCallback(url) && hasState(url, state));
            if (callback) waiter.receive(callback);
          });
        }
        let callbackUrl: string | undefined;
        if (useLoopback) {
          const server = await invoke<CallbackServerStatus>("assistant_desktop_callback_server_status");
          if (!server.running || !server.port) {
            throw new Error("Desktop debug sign-in requires the Avatar callback server on 127.0.0.1.");
          }
          await invoke("assistant_desktop_expect_oauth_callback", { state, provider });
          callbackUrl = `http://127.0.0.1:${server.port}/auth/callback`;
        }
        const url = createAssistantProviderAuthUrl(brokerOrigin, {
          provider,
          state,
          callbackMode: useLoopback ? "loopback" : "deeplink",
          callbackUrl,
          callbackScheme: CALLBACK_SCHEME,
          theme: currentTheme(),
        });
        await openUrl(url);
        return await waiter.promise;
      } finally {
        waiter.dispose();
        unlisten?.();
        if (useLoopback) {
          await invoke("assistant_desktop_cancel_oauth_callback", { state }).catch(() => undefined);
        }
        sessionStorage.removeItem(PENDING_KEY);
      }
    },
    consumePendingCallback: async () => {
      const pending = readPending();
      if (!pending) return null;
      if (await invoke<boolean>("assistant_desktop_oauth_uses_loopback")) {
        const callback = await invoke<string | null>("assistant_desktop_take_oauth_callback");
        return callback ? consume(callback, pending.provider, pending.state) : null;
      }
      const current = await getCurrent().catch(() => null);
      const callback = current?.find((url) => isAuthCallback(url));
      if (!callback) return null;
      return consume(callback, pending.provider, pending.state);
    },
  };
}

function createCallbackWaiter(
  provider: AssistantAuthProvider,
  state: string,
): {
  promise: Promise<AssistantProviderAuthResult>;
  receive: (callback: string) => void;
  fail: (error: unknown) => void;
  dispose: () => void;
} {
  let resolve!: (result: AssistantProviderAuthResult) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<AssistantProviderAuthResult>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const timeout = window.setTimeout(() => {
    reject(new Error("Provider sign-in timed out. Try again."));
  }, CALLBACK_TIMEOUT_MS);
  return {
    promise,
    receive: (callback) => {
      if (!hasState(callback, state)) return;
      try {
        resolve(consume(callback, provider, state));
      } catch (error) {
        reject(error instanceof Error ? error : new Error("Provider callback is invalid."));
      }
    },
    fail: (error) => reject(error instanceof Error ? error : new Error("Provider callback was unavailable.")),
    dispose: () => window.clearTimeout(timeout),
  };
}

function consume(
  callback: string,
  provider: AssistantAuthProvider,
  state: string,
): AssistantProviderAuthResult {
  const result = parseAssistantProviderCallbackUrl(callback, state, CALLBACK_SCHEME);
  if (result.provider !== provider) {
    throw new Error("Avatar OAuth callback returned the wrong provider.");
  }
  sessionStorage.removeItem(PENDING_KEY);
  return result;
}

function readPending(): { provider: AssistantAuthProvider; state: string } | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(PENDING_KEY) ?? "null") as {
      provider?: unknown;
      state?: unknown;
    } | null;
    if (
      value
      && (value.provider === "google" || value.provider === "apple")
      && typeof value.state === "string"
    ) {
      return { provider: value.provider, state: value.state };
    }
  } catch {
    sessionStorage.removeItem(PENDING_KEY);
  }
  return null;
}

function isAuthCallback(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === `${CALLBACK_SCHEME}:` && url.hostname === "auth";
  } catch {
    return false;
  }
}

function hasState(value: string, state: string): boolean {
  try {
    return new URL(value).searchParams.get("state") === state;
  } catch {
    return false;
  }
}

function currentTheme(): "light" | "dark" {
  return getAppearanceTheme();
}
