export type AssistantAuthProvider = "google" | "apple";
export type AssistantProviderCallbackMode = "deeplink" | "loopback";

export interface AssistantProviderAuthResult {
  provider: AssistantAuthProvider;
  customToken: string;
  state: string;
}

export interface AssistantNativeProviderAuthResult {
  provider: AssistantAuthProvider;
  idToken: string;
  accessToken?: string;
  nonce?: string;
}

export interface AssistantProviderAuthBridge {
  authenticate(provider: AssistantAuthProvider): Promise<AssistantProviderAuthResult | AssistantNativeProviderAuthResult>;
  consumePendingCallback?(): Promise<AssistantProviderAuthResult | null>;
}

export interface AssistantProviderAuthRequest {
  provider: AssistantAuthProvider;
  state: string;
  callbackMode: AssistantProviderCallbackMode;
  callbackUrl?: string;
  callbackScheme?: "openrtc-avatar" | "openrtc-assistant" | "openrtc-assistant-avatar";
  theme: "light" | "dark";
}

const FIREBASE_PROJECT_ID = /^[a-z0-9][a-z0-9-]{4,28}[a-z0-9]$/;
const CALLBACK_STATE = /^[A-Za-z0-9_-]{32,128}$/;
const CUSTOM_TOKEN_MAX_LENGTH = 16 * 1024;
const FIREBASE_CUSTOM_TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const CALLBACK_URL_MAX_LENGTH = 24 * 1024;
export const AVATAR_AUTH_CALLBACK_SCHEME = "openrtc-avatar";
export const ASSISTANT_AUTH_CALLBACK_SCHEME = "openrtc-assistant";
export const ASSISTANT_AUTH_CALLBACK_HOST = "auth";

export function assistantFirebaseHostingOrigin(projectId: string): string {
  const normalized = projectId.trim().toLowerCase();
  if (!FIREBASE_PROJECT_ID.test(normalized)) {
    throw new Error("Assistant Firebase project id is invalid.");
  }
  // This is also the Firebase Auth helper origin. Keeping the broker and the
  // helper together avoids cross-site redirect state in modern browsers.
  return `https://${normalized}.firebaseapp.com`;
}

export function resolveAssistantAuthBrokerOrigin(input: {
  projectId: string;
  configuredOrigin?: string;
}): string {
  const canonical = assistantFirebaseHostingOrigin(input.projectId);
  const legacy = canonical.replace(".firebaseapp.com", ".web.app");
  const configured = input.configuredOrigin?.trim();
  if (!configured) return canonical;
  const url = new URL(configured);
  const local = url.protocol === "http:"
    && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  const canonicalHosted = url.origin === canonical || url.origin === legacy;
  if (
    (local || canonicalHosted)
    && url.pathname === "/"
    && !url.search
    && !url.hash
    && !url.username
    && !url.password
  ) {
    return url.origin;
  }
  throw new Error("Assistant OAuth broker origin is not approved.");
}

export function canonicalAssistantAuthBrokerUrl(urlValue: string, projectId: string): string | null {
  const url = new URL(urlValue);
  const canonical = assistantFirebaseHostingOrigin(projectId);
  const legacy = canonical.replace(".firebaseapp.com", ".web.app");
  if (url.origin !== legacy || url.pathname !== "/auth/init") return null;
  return new URL(`${url.pathname}${url.search}${url.hash}`, canonical).toString();
}

export function createAssistantProviderAuthUrl(
  brokerOrigin: string,
  request: AssistantProviderAuthRequest,
): string {
  requireAssistantProviderState(request.state);
  const origin = new URL(brokerOrigin);
  if (origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("Assistant OAuth broker must be an origin.");
  }
  const callbackUrl = request.callbackMode === "loopback"
    ? requireAssistantLoopbackCallback(request.callbackUrl)
    : undefined;
  const url = new URL("/auth/init", origin);
  url.searchParams.set("source", "external_app");
  url.searchParams.set("provider", request.provider);
  url.searchParams.set("state", request.state);
  url.searchParams.set("callback_mode", request.callbackMode);
  url.searchParams.set("protocol", requireCallbackScheme(request.callbackScheme));
  url.searchParams.set("theme", request.theme);
  if (callbackUrl) url.searchParams.set("callback_url", callbackUrl);
  if (request.provider === "google") url.searchParams.set("prompt", "select_account");
  return url.toString();
}

export function parseAssistantProviderAuthRequest(urlValue: string): AssistantProviderAuthRequest {
  const url = new URL(urlValue);
  if (url.pathname !== "/auth/init" || url.searchParams.get("source") !== "external_app") {
    throw new Error("Assistant OAuth request path is invalid.");
  }
  const provider = requireAssistantProvider(url.searchParams.get("provider"));
  const state = requireAssistantProviderState(url.searchParams.get("state"));
  const callbackMode = url.searchParams.get("callback_mode");
  if (callbackMode !== "deeplink" && callbackMode !== "loopback") {
    throw new Error("Assistant OAuth callback mode is invalid.");
  }
  const protocol = url.searchParams.get("protocol");
  if (
    protocol !== ASSISTANT_AUTH_CALLBACK_SCHEME
    && protocol !== AVATAR_AUTH_CALLBACK_SCHEME
    && protocol !== "openrtc-assistant-avatar"
  ) {
    throw new Error("Avatar OAuth callback protocol is invalid.");
  }
  return {
    provider,
    state,
    callbackMode,
    callbackUrl: callbackMode === "loopback"
      ? requireAssistantLoopbackCallback(url.searchParams.get("callback_url"))
      : undefined,
    theme: url.searchParams.get("theme") === "dark" ? "dark" : "light",
    ...(protocol === AVATAR_AUTH_CALLBACK_SCHEME || protocol === "openrtc-assistant-avatar"
      ? { callbackScheme: protocol }
      : {}),
  };
}

export function createAssistantProviderCallbackUrl(
  request: AssistantProviderAuthRequest,
  customToken: string,
): string {
  const token = requireAssistantCustomToken(customToken);
  const target = request.callbackMode === "loopback"
    ? new URL(requireAssistantLoopbackCallback(request.callbackUrl))
    : new URL(`${requireCallbackScheme(request.callbackScheme)}://${ASSISTANT_AUTH_CALLBACK_HOST}`);
  target.searchParams.set("provider", request.provider);
  target.searchParams.set("state", requireAssistantProviderState(request.state));
  target.searchParams.set("custom_token", token);
  return target.toString();
}

export function parseAssistantProviderCallbackUrl(
  urlValue: string,
  expectedState: string,
  expectedScheme: AssistantProviderAuthRequest["callbackScheme"] = ASSISTANT_AUTH_CALLBACK_SCHEME,
): AssistantProviderAuthResult {
  if (urlValue.length > CALLBACK_URL_MAX_LENGTH) {
    throw new Error("Assistant OAuth callback is too large.");
  }
  const url = new URL(urlValue);
  const isDeepLink = url.protocol === `${requireCallbackScheme(expectedScheme)}:`
    && url.hostname === ASSISTANT_AUTH_CALLBACK_HOST
    && (url.pathname === "" || url.pathname === "/");
  const isLoopback = url.protocol === "http:"
    && url.hostname === "127.0.0.1"
    && Boolean(url.port)
    && url.pathname === "/auth/callback";
  if (!isDeepLink && !isLoopback) {
    throw new Error("Assistant OAuth callback target is invalid.");
  }
  const state = requireAssistantProviderState(url.searchParams.get("state"));
  if (state !== requireAssistantProviderState(expectedState)) {
    throw new Error("Assistant OAuth callback state does not match.");
  }
  return {
    provider: requireAssistantProvider(url.searchParams.get("provider")),
    state,
    customToken: requireAssistantCustomToken(url.searchParams.get("custom_token")),
  };
}

export function createAssistantProviderState(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return base64Url(bytes);
}

function requireAssistantProvider(value: string | null): AssistantAuthProvider {
  if (value !== "google" && value !== "apple") {
    throw new Error("Assistant OAuth provider is invalid.");
  }
  return value;
}

function requireAssistantProviderState(value: string | null): string {
  const normalized = value?.trim() ?? "";
  if (!CALLBACK_STATE.test(normalized)) {
    throw new Error("Assistant OAuth callback state is invalid.");
  }
  return normalized;
}

function requireAssistantCustomToken(value: string | null): string {
  const normalized = value?.trim() ?? "";
  if (
    !normalized
    || normalized.length > CUSTOM_TOKEN_MAX_LENGTH
    || !FIREBASE_CUSTOM_TOKEN.test(normalized)
  ) {
    throw new Error("Assistant OAuth custom token is invalid.");
  }
  return normalized;
}

function requireAssistantLoopbackCallback(value: string | null | undefined): string {
  if (!value) throw new Error("Assistant OAuth loopback callback is missing.");
  const url = new URL(value);
  if (
    url.protocol !== "http:"
    || url.hostname !== "127.0.0.1"
    || !url.port
    || url.pathname !== "/auth/callback"
    || url.search
    || url.hash
    || url.username
    || url.password
  ) {
    throw new Error("Assistant OAuth loopback callback is invalid.");
  }
  return url.toString();
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, "");
}

function requireCallbackScheme(
  value: unknown,
): "openrtc-avatar" | "openrtc-assistant" | "openrtc-assistant-avatar" {
  if (value === undefined || value === "openrtc-assistant") return "openrtc-assistant";
  if (value === "openrtc-avatar" || value === "openrtc-assistant-avatar") return value;
  throw new Error("Avatar OAuth callback protocol is invalid.");
}
