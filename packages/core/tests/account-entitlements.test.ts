import { describe, expect, it, vi } from "vitest";
import { hostedAccountPlatform, readAccountEntitlementDenial, setAccountDeviceProfile, accountDeviceProfile } from "../src/accountEntitlements.js";

describe("account entitlement denials", () => {
  it("reads the server device list from a callable error", () => {
    const denial = readAccountEntitlementDenial({
      message: "This account already has 2 devices, which is the limit for this plan. Open Devices, remove one you no longer use, and pair again.",
      details: {
        reason: "device-limit",
        managePath: "devices",
        limit: 2,
        devices: [{ deviceId: "laptop", name: "Old laptop", platform: "macos", lastSeenAt: "2026-11-02T08:30:00.000Z" }],
      },
    });
    expect(denial).toEqual({
      reason: "device-limit",
      message: "This account already has 2 devices, which is the limit for this plan. Open Devices, remove one you no longer use, and pair again.",
      managePath: "devices",
      limit: 2,
      devices: [{ deviceId: "laptop", name: "Old laptop", platform: "macos", lastSeenAt: "2026-11-02T08:30:00.000Z" }],
    });
  });

  it("tells an iPad, whose web view calls itself a Mac, from a Mac", () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    const userAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
    vi.stubGlobal("navigator", { userAgent, maxTouchPoints: 5 });
    expect(hostedAccountPlatform()).toBe("ios");
    vi.stubGlobal("navigator", { userAgent, maxTouchPoints: 0 });
    expect(hostedAccountPlatform()).toBe("macos");
    vi.unstubAllGlobals();
  });

  it("reports a browser as web and keeps the device label bounded", () => {
    expect(hostedAccountPlatform()).toBe("web");
    // Before the app names the device, the account list still learns what it is.
    expect(accountDeviceProfile()).toEqual({ name: "This device", platform: "web" });
    setAccountDeviceProfile({ name: "  Studio PC  ", platform: "windows" });
    expect(accountDeviceProfile()).toEqual({ name: "Studio PC", platform: "windows" });
  });
});
