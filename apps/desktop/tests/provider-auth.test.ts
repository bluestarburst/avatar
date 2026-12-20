// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAssistantProviderCallbackUrl } from "@assistant/core/auth";

const native = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  openUrl: vi.fn(),
  onOpenUrl: vi.fn(),
  getCurrent: vi.fn(),
  loopbackListener: null as null | (() => void),
  deepLinkListener: null as null | ((urls: string[]) => void),
  pendingCallback: null as string | null,
  loopback: true,
  healthy: true,
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: native.listen }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: native.openUrl }));
vi.mock("@tauri-apps/plugin-deep-link", () => ({
  onOpenUrl: native.onOpenUrl,
  getCurrent: native.getCurrent,
}));

import { createDesktopProviderAuthBridge } from "../src/providerAuth";

beforeEach(() => {
  vi.clearAllMocks();
  native.loopback = true;
  native.healthy = true;
  native.pendingCallback = null;
  native.loopbackListener = null;
  native.deepLinkListener = null;
  sessionStorage.clear();
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  native.listen.mockImplementation(async (_event: string, listener: () => void) => {
    native.loopbackListener = listener;
    return () => { native.loopbackListener = null; };
  });
  native.onOpenUrl.mockImplementation(async (listener: (urls: string[]) => void) => {
    native.deepLinkListener = listener;
    return () => { native.deepLinkListener = null; };
  });
  native.getCurrent.mockResolvedValue(null);
  native.openUrl.mockResolvedValue(undefined);
  native.invoke.mockImplementation(async (command: string) => {
    if (command === "assistant_desktop_oauth_uses_loopback") return native.loopback;
    if (command === "assistant_desktop_callback_server_status") {
      return { running: native.healthy, port: native.healthy ? 1431 : null };
    }
    if (command === "assistant_desktop_take_oauth_callback") {
      const callback = native.pendingCallback;
      native.pendingCallback = null;
      return callback;
    }
    return undefined;
  });
});

describe("desktop provider callback ownership", () => {
  const bridge = () => createDesktopProviderAuthBridge({ projectId: "openrtc-assistant-prod" })!;

  it("health-checks the startup loopback server and consumes one validated callback", async () => {
    const authentication = bridge().authenticate("google");
    await vi.waitFor(() => expect(native.openUrl).toHaveBeenCalledOnce());
    const authUrl = new URL(native.openUrl.mock.calls[0]![0]);
    expect(authUrl.origin).toBe("https://openrtc-assistant-prod.firebaseapp.com");
    expect(authUrl.searchParams.get("callback_mode")).toBe("loopback");
    expect(authUrl.searchParams.get("callback_url"))
      .toBe("http://127.0.0.1:1431/auth/callback");
    expect(native.invoke.mock.calls.map(([command]) => command)).toEqual(expect.arrayContaining([
      "assistant_desktop_callback_server_status",
      "assistant_desktop_expect_oauth_callback",
    ]));
    native.pendingCallback = createAssistantProviderCallbackUrl({
      provider: "google",
      state: authUrl.searchParams.get("state")!,
      callbackMode: "loopback",
      callbackUrl: "http://127.0.0.1:1431/auth/callback",
      theme: "light",
    }, "header.payload.signature");
    native.loopbackListener?.();
    await expect(authentication).resolves.toMatchObject({
      provider: "google",
      customToken: "header.payload.signature",
    });
    expect(native.pendingCallback).toBeNull();
    expect(native.loopbackListener).toBeNull();
  });

  it("fails closed before provider launch when the debug listener is unavailable", async () => {
    native.healthy = false;
    await expect(bridge().authenticate("google")).rejects.toThrow("callback server");
    expect(native.openUrl).not.toHaveBeenCalled();
  });

  it("keeps signed releases on the registered custom scheme", async () => {
    native.loopback = false;
    const authentication = bridge().authenticate("apple");
    await vi.waitFor(() => expect(native.openUrl).toHaveBeenCalledOnce());
    const authUrl = new URL(native.openUrl.mock.calls[0]![0]);
    expect(authUrl.searchParams.get("callback_mode")).toBe("deeplink");
    expect(authUrl.searchParams.get("protocol")).toBe("openrtc-avatar");
    expect(native.invoke.mock.calls.map(([command]) => command))
      .not.toContain("assistant_desktop_callback_server_status");
    const callback = createAssistantProviderCallbackUrl({
      provider: "apple",
      state: authUrl.searchParams.get("state")!,
      callbackMode: "deeplink",
      callbackScheme: "openrtc-avatar",
      theme: "light",
    }, "header.payload.signature");
    native.deepLinkListener?.([callback]);
    await expect(authentication).resolves.toMatchObject({ provider: "apple" });
  });
});
