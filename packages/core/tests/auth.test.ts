import { describe, expect, it } from "vitest";
import {
  authKeepsOpenRtcSession,
  assistantFirebaseHostingOrigin,
  canonicalAssistantAuthBrokerUrl,
  assistantFirebaseAuthConfigFromEnv,
  assistantOpenRtcSessionFromRuntimeAuth,
  createAssistantProviderAuthUrl,
  createAssistantProviderCallbackUrl,
  parseAssistantProviderAuthRequest,
  parseAssistantProviderCallbackUrl,
  resolveAssistantAuthBrokerOrigin,
  type AssistantAuthSnapshot,
} from "../src/auth.js";

describe("authKeepsOpenRtcSession", () => {
  const ready: AssistantAuthSnapshot = {
    state: "ready",
    account: { uid: "user-1", email: "me@example.com", displayName: null },
    session: {
      account: { uid: "user-1", email: "me@example.com", displayName: null },
      principalId: "user-1",
      auth: { getAssertion: async () => "assertion" },
    },
    error: null,
  };

  it("keeps the OpenRTC session for the same Firebase principal", () => {
    expect(authKeepsOpenRtcSession(ready, "user-1")).toBe(true);
  });

  it("clears the session on principal change or before the first ready publish", () => {
    expect(authKeepsOpenRtcSession(ready, "user-2")).toBe(false);
    expect(authKeepsOpenRtcSession({ state: "loading", account: null, session: null, error: null }, "user-1")).toBe(false);
    expect(authKeepsOpenRtcSession({
      state: "refreshing",
      account: ready.account,
      session: null,
      error: null,
    }, "user-1")).toBe(false);
  });
});

describe("Assistant account runtime configuration", () => {
  it("normalizes a bounded app assertion into the provider-neutral session contract", async () => {
    const expiresAtMs = Date.now() + 60_000;
    const session = assistantOpenRtcSessionFromRuntimeAuth({
      userId: " scoped-user ",
      assertion: " identity-assertion ",
      providerId: "assistant-firebase",
      expiresAtMs,
    });
    expect(session).toMatchObject({
      account: {
        uid: "scoped-user",
        email: null,
        displayName: "E2E account",
      },
      principalId: "scoped-user",
      auth: { providerId: "assistant-firebase" },
    });
    await expect(session.auth.getAssertion({
      audience: "https://api.openrtc.app/v2/assertions/exchange",
      forceRefresh: false,
    })).resolves.toBe("identity-assertion");
    await expect(session.auth.getSessionKey?.()).resolves.toBe("scoped-user");
  });

  it("rejects missing and expired native auth instead of starting anonymously", () => {
    expect(() => assistantOpenRtcSessionFromRuntimeAuth({
      userId: "user",
      assertion: "",
      expiresAtMs: Date.now() + 60_000,
    })).toThrow("OpenRTC identity assertion is missing");
    expect(() => assistantOpenRtcSessionFromRuntimeAuth({
      userId: "user",
      assertion: "assertion",
      expiresAtMs: Date.now() - 1,
    })).toThrow("OpenRTC runtime auth is expired");
  });

  it("requires only the consumer-owned Assistant Firebase identity", () => {
    expect(assistantFirebaseAuthConfigFromEnv({})).toBeNull();
    expect(assistantFirebaseAuthConfigFromEnv({
      VITE_ASSISTANT_FIREBASE_API_KEY: "assistant-key",
      VITE_ASSISTANT_FIREBASE_PROJECT_ID: "assistant-project",
      VITE_ASSISTANT_FIREBASE_APP_ID: "assistant-app-id",
      VITE_ASSISTANT_OPENRTC_ASSERTION_PROVIDER_ID: "assistant-firebase",
    })).toEqual({
      appFirebase: {
        apiKey: "assistant-key",
        authDomain: "assistant-project.firebaseapp.com",
        projectId: "assistant-project",
        appId: "assistant-app-id",
      },
      functionsRegion: undefined,
      assertionProviderId: "assistant-firebase",
    });
  });
});

describe("Assistant provider OAuth contract", () => {
  const request = {
    provider: "google" as const,
    state: "abcdefghijklmnopqrstuvwxyzABCDEF",
    callbackMode: "loopback" as const,
    callbackUrl: "http://127.0.0.1:1431/auth/callback",
    theme: "dark" as const,
  };
  const token = "header.payload.signature";

  it("pins production auth to the Assistant Firebase Hosting origin", () => {
    expect(assistantFirebaseHostingOrigin("openrtc-assistant-prod"))
      .toBe("https://openrtc-assistant-prod.firebaseapp.com");
    expect(resolveAssistantAuthBrokerOrigin({
      projectId: "openrtc-assistant-prod",
    })).toBe("https://openrtc-assistant-prod.firebaseapp.com");
    expect(resolveAssistantAuthBrokerOrigin({
      projectId: "openrtc-assistant-prod",
      configuredOrigin: "https://openrtc-assistant-prod.web.app",
    })).toBe("https://openrtc-assistant-prod.web.app");
    expect(canonicalAssistantAuthBrokerUrl(
      "https://openrtc-assistant-prod.web.app/auth/init?provider=google&state=abc",
      "openrtc-assistant-prod",
    )).toBe("https://openrtc-assistant-prod.firebaseapp.com/auth/init?provider=google&state=abc");
    expect(canonicalAssistantAuthBrokerUrl(
      "https://openrtc-assistant-prod.firebaseapp.com/auth/init?provider=google",
      "openrtc-assistant-prod",
    )).toBeNull();
    expect(() => resolveAssistantAuthBrokerOrigin({
      projectId: "openrtc-assistant-prod",
      configuredOrigin: "https://example.com",
    })).toThrow("not approved");
  });

  it("round-trips a bounded provider request and callback", () => {
    const authUrl = createAssistantProviderAuthUrl(
      "https://openrtc-assistant-prod.web.app",
      request,
    );
    expect(parseAssistantProviderAuthRequest(authUrl)).toEqual(request);
    const callback = createAssistantProviderCallbackUrl(request, token);
    expect(parseAssistantProviderCallbackUrl(callback, request.state)).toEqual({
      provider: "google",
      state: request.state,
      customToken: token,
    });
  });

  it("rejects stale state, arbitrary callbacks, and non-JWT tokens", () => {
    const callback = createAssistantProviderCallbackUrl(request, token);
    expect(() => parseAssistantProviderCallbackUrl(
      callback,
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
    )).toThrow("state does not match");
    expect(() => parseAssistantProviderCallbackUrl(
      callback.replace("127.0.0.1", "localhost"),
      request.state,
    )).toThrow("target is invalid");
    expect(() => createAssistantProviderCallbackUrl(request, "not-a-token"))
      .toThrow("custom token is invalid");
  });
  it("routes Avatar sign-in to its registered scheme and rejects cross-product callbacks", () => {
    for (const scheme of ["openrtc-avatar", "openrtc-assistant-avatar"] as const) {
      const avatar = { ...request, callbackMode: "deeplink" as const, callbackScheme: scheme, callbackUrl: undefined };
      const url = createAssistantProviderAuthUrl("https://openrtc-assistant-prod.firebaseapp.com", avatar);
      const parsed = parseAssistantProviderAuthRequest(url);
      const callback = createAssistantProviderCallbackUrl(parsed, token);
      expect(new URL(callback).protocol).toBe(`${scheme}:`);
      expect(parseAssistantProviderCallbackUrl(callback, avatar.state, avatar.callbackScheme).customToken).toBe(token);
      expect(() => parseAssistantProviderCallbackUrl(callback, avatar.state)).toThrow("target is invalid");
      expect(() => parseAssistantProviderAuthRequest(url.replace(scheme, "arbitrary-app"))).toThrow("protocol is invalid");
    }
  });

});
