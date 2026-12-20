import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class {} }));

import { sanitizeDeviceDisplayName } from "../src/tauriBridge.js";

describe("sanitizeDeviceDisplayName", () => {
  it("keeps a normal computer name", () => {
    expect(sanitizeDeviceDisplayName("Morgan’s MacBook Pro")).toBe("Morgan’s MacBook Pro");
  });
  it("trims, strips control characters and collapses whitespace", () => {
    expect(sanitizeDeviceDisplayName("  Morgan-Pro\n\u0000\t")).toBe("Morgan-Pro");
    expect(sanitizeDeviceDisplayName("a\u0007b   c")).toBe("a b c");
  });
  it("caps length and rejects empty or non-string input", () => {
    expect(Array.from(sanitizeDeviceDisplayName("x".repeat(300))!)).toHaveLength(64);
    expect(sanitizeDeviceDisplayName("   ")).toBeUndefined();
    expect(sanitizeDeviceDisplayName(null)).toBeUndefined();
    expect(sanitizeDeviceDisplayName(42)).toBeUndefined();
  });
});
