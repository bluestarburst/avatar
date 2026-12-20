import { invoke } from "@tauri-apps/api/core";
import { getCurrent, onOpenUrl } from "@tauri-apps/plugin-deep-link";
import {
  AVATAR_AUTH_CALLBACK_SCHEME,
  createAssistantProviderAuthUrl,
  createAssistantProviderState,
  parseAssistantProviderCallbackUrl,
  resolveAssistantAuthBrokerOrigin,
  type AssistantAuthProvider,
  type AssistantProviderAuthBridge,
  type AssistantProviderAuthResult,
} from "@assistant/core/auth";

const PENDING_KEY = "assistant.oauth.mobile.pending.v1";
const CALLBACK_TIMEOUT_MS = 5 * 60_000;

export function createMobileProviderAuthBridge(input: {
  projectId: string;
  configuredOrigin?: string;
}): AssistantProviderAuthBridge | undefined {
  if (!("__TAURI_INTERNALS__" in window)) return undefined;
  return {
    authenticate: async (provider) => {
      const platform = await nativePlatform();
      if (platform === "ios") {
        sessionStorage.removeItem(PENDING_KEY);
        try {
          const result = await invoke<{
            provider?: AssistantAuthProvider;
            idToken?: string;
            accessToken?: string;
            nonce?: string;
          }>("plugin:in-app-browser|open_auth_session", { payload: { provider } });
          if (result.provider !== provider || !result.idToken) {
            throw new Error("Provider sign-in did not return a valid identity token.");
          }
          return {
            provider,
            idToken: result.idToken,
            ...(result.accessToken ? { accessToken: result.accessToken } : {}),
            ...(result.nonce ? { nonce: result.nonce } : {}),
          };
        } catch (error) {
          throw nativeAuthError(error);
        }
      }
      const state = createAssistantProviderState();
      sessionStorage.setItem(PENDING_KEY, JSON.stringify({ provider, state }));
      const url = createAssistantProviderAuthUrl(resolveAssistantAuthBrokerOrigin(input), {
        provider,
        state,
        callbackMode: "deeplink",
        callbackScheme: AVATAR_AUTH_CALLBACK_SCHEME,
        theme: currentTheme(),
      });
      const callback = waitForCallback(provider, state);
      await invoke("plugin:in-app-browser|open_chrome", { payload: { url } });
      return await callback;
    },
    consumePendingCallback: async () => {
      const pending = readPending();
      if (!pending) return null;
      const current = await getCurrent().catch(() => null);
      const callback = current?.find((url) => isAuthCallback(url));
      if (!callback) return null;
      return consume(callback, pending.provider, pending.state);
    },
  };
}

function nativeAuthError(error: unknown): Error {
  if (error instanceof Error) return error;
  const code = typeof error === "string" ? error : "";
  if (code === "AUTH_SESSION_CANCELLED") return new Error("Sign-in was cancelled.");
  if (code === "AUTH_SESSION_GOOGLE_CONFIG_MISSING") {
    return new Error("Google sign-in is not configured for this iOS app.");
  }
  if (code === "AUTH_SESSION_IN_PROGRESS") return new Error("Sign-in is already in progress.");
  return new Error(code.startsWith("AUTH_SESSION_")
    ? `Provider sign-in failed (${code}).`
    : "Unable to start provider sign-in.");
}

async function waitForCallback(
  provider: AssistantAuthProvider,
  state: string,
): Promise<AssistantProviderAuthResult> {
  return await new Promise((resolve, reject) => {
    let unlisten: (() => void) | undefined;
    const timeout = window.setTimeout(() => {
      unlisten?.();
      sessionStorage.removeItem(PENDING_KEY);
      reject(new Error("Provider sign-in timed out. Try again."));
    }, CALLBACK_TIMEOUT_MS);
    void onOpenUrl((urls) => {
      const callback = urls.find((value) => isAuthCallback(value));
      if (!callback) return;
      window.clearTimeout(timeout);
      unlisten?.();
      try {
        resolve(consume(callback, provider, state));
      } catch (error) {
        reject(error);
      }
    }).then((dispose) => {
      unlisten = dispose;
    }).catch(reject);
  });
}

function consume(
  callback: string,
  provider: AssistantAuthProvider,
  state: string,
): AssistantProviderAuthResult {
  const result = parseAssistantProviderCallbackUrl(callback, state, AVATAR_AUTH_CALLBACK_SCHEME);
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
    return url.protocol === `${AVATAR_AUTH_CALLBACK_SCHEME}:` && url.hostname === "auth";
  } catch {
    return false;
  }
}

async function nativePlatform(): Promise<string> {
  return await invoke<string>("assistant_mobile_platform");
}

function currentTheme(): "light" | "dark" {
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
