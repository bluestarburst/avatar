import { invoke } from "@tauri-apps/api/core";
import { isNativeShell } from "./nativeShell.js";

/** Metadata-only real-device instrumentation. The native command is also
 * disabled unless this is an iOS debug build. */
export function isDeviceDebugEnabled(): boolean {
  return import.meta.env.VITE_ASSISTANT_DEVICE_DEBUG === "1";
}

export function emitDeviceDebugEvent(kind: string, detail: Record<string, string | undefined> = {}): void {
  if (!isDeviceDebugEnabled() || !isNativeShell()) return;
  void invoke("assistant_mobile_device_debug_event", { event: JSON.stringify({ kind, ...detail }) }).catch(() => undefined);
}

/** Maps error text to a stable diagnostic category without exporting the text. */
export function deviceDebugErrorCode(error: unknown): string {
  if (
    error
    && typeof error === "object"
    && "code" in error
    && typeof error.code === "string"
    && /^openrtc-start-(runtime-construction|capability-activation|device-watch)$/.test(error.code)
  ) {
    return error.code;
  }
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  if (message.includes("rollback-only firebase auth host") || message.includes("import openrtc/auth")) {
    return "browser-auth-host-missing";
  }
  if (message.includes("must supply an authprovider") || message.includes("authprovider")) {
    return "auth-provider-required";
  }
  if (message.includes("assertion") && (message.includes("mint") || message.includes("issue") || message.includes("callable"))) {
    return "assertion-mint";
  }
  if (message.includes("functions/") || message.includes("firebaseerror") || message.includes("httpscallable")) {
    return "firebase-functions";
  }
  if (message.includes("failed to fetch") || message.includes("load failed") || message.includes("networkerror")) {
    return "network";
  }
  if (message.includes("webassembly") || message.includes("compileerror") || message.includes("wasm")) {
    return "browser-runtime-import";
  }
  if (message.includes("indexeddb") || message.includes("quotaexceeded") || message.includes("storage is unavailable")) {
    return "local-store";
  }
  if (message.includes("coordinationgateway") || message.includes("grantprovider") || message.includes("managed coordination")) {
    return "coordination-grant";
  }
  if (/\bhttp(?: error| status)?:?\s*402\b|\b402 payment required\b/u.test(message)) return "service-admission-rejected";
  if (message.includes("conversation index response does not match its keyset request")) return "workspace-index-request-mismatch";
  if (message.includes("conversation index page omitted its continuation key")) return "workspace-index-continuation-missing";
  if (message.includes("conversation index contains another host workspace")) return "workspace-index-host-mismatch";
  if (message.includes("conversation sync response does not match its requested cursor")) return "workspace-sync-request-mismatch";
  if (message.includes("conversation sync contains another host workspace")) return "workspace-sync-host-mismatch";
  if (message.includes("different conversation sync commit is still awaiting")) return "workspace-sync-pending-ack-mismatch";
  if (message.includes("conversation sync checkpoint receipt does not match")) return "workspace-sync-checkpoint-mismatch";
  if (message.includes("conversation sync page starts after")) return "workspace-sync-page-gap";
  if (message.includes("conversation sync cursor bounds are invalid")) return "workspace-sync-cursor-bounds";
  if (message.includes("conversation sync changes are not strictly ordered")) return "workspace-sync-page-order";
  if (message.includes("not currently routable") || message.includes("no public connection")
    || message.includes("no openrtc route") || message.includes("has no direct authorized route")
    || (message.startsWith("[openrtc] peer") && message.includes("is not connected"))
    || message === "not found") return "openrtc-route-unavailable";
  if (message.includes("jwks") || message.includes("issuer") || message.includes("identity provider")) return "identity-provider-registration";
  if (
    message.includes("origin")
    && (message.includes("allowed") || message.includes("forbidden") || message.includes("enabled"))
  ) {
    return "origin-registration";
  }
  if (/\b(401|403)\b/u.test(message)) return "admission-rejected";
  if (message.includes("requires native ipc") || message.includes("native ipc unavailable")) return "native-ipc-unavailable";
  if (message.includes("native auth token unavailable")) return "native-auth-missing";
  if (message.includes("does not support startmanagedsessionnative")) return "native-managed-session-unsupported";
  if (message.includes("managed native presence failed initial publication")) return "native-presence-initial-publication";
  if (message.includes("runtime auth-scoped user id")) return "native-auth-scope";
  if (message.includes("native managed session startup requires an authenticated user")) return "native-auth-scope";
  if (message.includes("native runtime started without a node id") || message.includes("native node id unavailable")) return "native-node-id";
  if (message.includes("command") && message.includes("not found")) return "native-command-missing";
  if (message.includes("refusing wasm runtime init") || message.includes("wasm fallback disabled")) return "native-wasm-guard";
  if (message.includes("browser wasm runtime is not installed")) return "browser-runtime-import";
  if (message.includes("native incoming stream bridge")) return "native-stream-bridge";
  if (message.includes("native pluto sso")) return "native-auth-bootstrap";
  if (message.includes("api key") || message.includes("configuration")) return "configuration";
  if (message.includes("permission") || message.includes("command")) return "permission";
  if (message.includes("keychain")) return "keychain";
  if (message.includes("credential")) return "credential-store";
  if (message.includes("native") || message.includes("tauri")) return "native-runtime";
  if (message.includes("different assistant host is already selected")) return "enrollment-host-migration-required";
  if (message.includes("secure device enrollment")) return "enrollment-timeout";
  if (message.includes("stored device signing identity belongs to another")) return "enrollment-identity-mismatch";
  if (message.includes("does not match the active request")) return "enrollment-request-mismatch";
  if (message.includes("changed the pinned host identity")) return "enrollment-host-identity-mismatch";
  if (message.includes("outside the accepted time window")) return "enrollment-time-window";
  if (message.includes("device enrollment signature")) return "enrollment-signature";
  if (message.includes("device enrollment")) return "enrollment";
  if (message.includes("canonical conversation history changed across host restart")) {
    return "workspace-restart-history-mismatch";
  }
  const workspaceTimeout = message.match(
    /canonical workspace (create-commit|join-projection|prompt-commit|prompt-final) timed out/u,
  );
  if (workspaceTimeout) {
    return `workspace-${workspaceTimeout[1]}-timeout`;
  }
  if (message.includes("did not receive a commit cursor")) {
    return "workspace-commit-timeout";
  }
  if (message.includes("restart probe did not append")) {
    return "workspace-restart-append-invalid";
  }
  if (message.includes("canonical assistant response was not projected")) {
    return "workspace-projection-missing";
  }
  if (message.includes("did not advance from its durable offline cursor")) {
    return "workspace-cursor-catchup";
  }
  if (message.includes("repository") || message.includes("store")) return "local-store";
  if (message.includes("network") || message.includes("fetch") || message.includes("connect")) return "network";
  if (error instanceof TypeError) return "type-error";
  return "unclassified";
}

/** Fixed vocabulary only: diagnostics must never export URLs, keys, or tokens. */
export function deviceDebugErrorTerms(error: unknown): string {
  const safeWords = new Set([
    "admission", "api", "assertion", "auth", "bridge", "capability", "certificate",
    "client", "command", "configuration", "credential", "denied", "device",
    "directory", "endpoint", "failed", "firebase", "forbidden", "function",
    "gateway", "identity", "initial", "invalid", "invoke", "ipc", "issuer",
    "jwks", "key", "keychain", "missing", "native", "network", "not",
    "openrtc", "permission", "plugin", "presence", "provider", "registration",
    "required", "runtime", "scope", "session", "signing", "start", "storage",
    "tauri", "timeout", "token", "trust", "unavailable", "unknown", "user",
    "account", "active", "app", "application", "browser", "cors", "exchange",
    "found", "manifest", "owner", "registered", "requested", "response", "rejected",
    "batch", "cursor", "digest", "envelope", "history", "index", "invalid", "limit",
    "malformed", "message", "page", "projection", "signature", "snapshot", "sync",
    "peer", "route", "routable", "settled", "transport", "handshake", "channel",
    "ready", "closed", "disconnected", "expired", "waiting", "wait", "reachable",
    "activation", "callable", "compile", "construction", "control", "enabled",
    "explicitly", "fetch", "functions", "grant", "host", "import", "indexeddb",
    "install", "installed", "instantiate", "internal", "legacy", "mint", "origin",
    "persistence", "plane", "quota", "region", "rollback", "supply", "unavailable",
    "wasm", "watch", "webassembly",
    "epoch", "outside", "pairing", "payload", "protocol", "stale", "targets",
    "timestamp", "window",
  ]);
  const messages: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    messages.push(current instanceof Error ? current.message : String(current));
    current = current && typeof current === "object" && "cause" in current
      ? current.cause
      : undefined;
  }
  return (messages.join(" ").toLowerCase().match(/[a-z]+/gu) ?? [])
    .filter((word) => safeWords.has(word))
    .slice(0, 20)
    .join("-") || "unclassified";
}
