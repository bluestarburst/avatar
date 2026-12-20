import { describe, expect, it } from "vitest";
import { deviceRuntimeInstallationSchema } from "@assistant/core/harness-fleet";

describe("opencode runtime installation wire name", () => {
  it("accepts opencode as a runtime id", () => {
    expect(deviceRuntimeInstallationSchema.parse({
      runtime: "opencode",
      dataHome: "/data/opencode",
      selected: { ownership: "managed" },
      candidates: [{ ownership: "managed" }],
    }).runtime).toBe("opencode");
  });
});