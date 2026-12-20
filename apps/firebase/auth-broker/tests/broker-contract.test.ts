import { describe, expect, it } from "vitest";
import {
  canonicalAssistantAuthBrokerUrl,
  createAssistantProviderAuthUrl,
  parseAssistantProviderAuthRequest,
} from "@assistant/core/auth";
import type { User } from "firebase/auth";
import { isRedirectStateUnavailable, resolveHostedRedirectUser } from "../src/redirectUser";

describe("hosted Assistant OAuth broker contract", () => {
  it("accepts only the external-app request shape used by native clients", () => {
    const request = {
      provider: "apple" as const,
      state: "abcdefghijklmnopqrstuvwxyzABCDEF",
      callbackMode: "deeplink" as const,
      theme: "light" as const,
    };
    const url = createAssistantProviderAuthUrl(
      "https://openrtc-assistant-prod.web.app",
      request,
    );
    expect(parseAssistantProviderAuthRequest(url)).toEqual(request);
    expect(() => parseAssistantProviderAuthRequest(
      url.replace("source=external_app", "source=web_app"),
    )).toThrow("path is invalid");
  });

  it("moves old hosted links to the same origin as Firebase's redirect helper", () => {
    const oldUrl = "https://openrtc-assistant-prod.web.app/auth/init?source=external_app&provider=google";
    expect(canonicalAssistantAuthBrokerUrl(oldUrl, "openrtc-assistant-prod"))
      .toBe("https://openrtc-assistant-prod.firebaseapp.com/auth/init?source=external_app&provider=google");
  });

  it("accepts a restored user only for the pending request and provider", () => {
    const request = {
      provider: "google" as const,
      state: "abcdefghijklmnopqrstuvwxyzABCDEF",
      callbackMode: "deeplink" as const,
      theme: "light" as const,
    };
    const saved = JSON.stringify(request);
    const googleUser = { providerData: [{ providerId: "google.com" }] } as User;
    const appleUser = { providerData: [{ providerId: "apple.com" }] } as User;
    expect(resolveHostedRedirectUser(request, saved, saved, null, googleUser)).toBe(googleUser);
    expect(resolveHostedRedirectUser(request, null, saved, null, googleUser)).toBeNull();
    expect(() => resolveHostedRedirectUser(request, saved, saved + "x", null, googleUser))
      .toThrow("no longer matches");
    expect(() => resolveHostedRedirectUser(request, saved, saved, null, appleUser))
      .toThrow("different provider");
  });

  it("recovers only Firebase's missing redirect state, not provider failures", () => {
    expect(isRedirectStateUnavailable({ code: "auth/missing-initial-state" })).toBe(true);
    expect(isRedirectStateUnavailable(new Error("sessionStorage is inaccessible"))).toBe(true);
    expect(isRedirectStateUnavailable({ code: "auth/account-exists-with-different-credential" }))
      .toBe(false);
  });
});
