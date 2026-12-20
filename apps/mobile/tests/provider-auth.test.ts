// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMobileProviderAuthBridge } from "../src/providerAuth.js";

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));
vi.mock("@tauri-apps/plugin-deep-link", () => ({
  getCurrent: vi.fn(),
  onOpenUrl: vi.fn(),
}));

describe("iOS provider authorization", () => {
  beforeEach(() => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    native.invoke.mockReset();
    native.invoke.mockImplementation(async (command: string) => {
      if (command === "assistant_mobile_platform") return "ios";
      if (command === "plugin:in-app-browser|open_auth_session") {
        return { provider: "google", idToken: "google-id-token", accessToken: "google-access-token" };
      }
      throw new Error(`Unexpected command: ${command}`);
    });
  });

  it("obtains a native Google credential without sending the user through the hosted callback", async () => {
    const bridge = createMobileProviderAuthBridge({ projectId: "openrtc-assistant-prod" });
    await expect(bridge?.authenticate("google")).resolves.toEqual({
      provider: "google",
      idToken: "google-id-token",
      accessToken: "google-access-token",
    });
    expect(native.invoke).toHaveBeenCalledWith(
      "plugin:in-app-browser|open_auth_session",
      { payload: { provider: "google" } },
    );
  });

  it("shows the native failure code instead of a generic account error", async () => {
    native.invoke.mockImplementation(async (command: string) => {
      if (command === "assistant_mobile_platform") return "ios";
      throw "AUTH_SESSION_GOOGLE_CONFIG_MISSING";
    });
    const bridge = createMobileProviderAuthBridge({ projectId: "openrtc-assistant-prod" });
    await expect(bridge?.authenticate("google")).rejects.toThrow(
      "Google sign-in is not configured for this iOS app.",
    );
  });
});
