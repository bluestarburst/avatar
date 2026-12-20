import { describe, expect, it } from "vitest";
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

  it("reports a browser as web and keeps the device label bounded", () => {
    expect(hostedAccountPlatform()).toBe("web");
    setAccountDeviceProfile({ name: "  Studio PC  ", platform: "windows" });
    expect(accountDeviceProfile()).toEqual({ name: "Studio PC", platform: "windows" });
  });
});
