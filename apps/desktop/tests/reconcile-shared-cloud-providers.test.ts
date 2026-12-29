import { describe, expect, it } from "vitest";
import { planSharedCloudProviderReconcile } from "../src/settings/reconcileSharedCloudProviders.ts";

describe("planSharedCloudProviderReconcile", () => {
  it("keeps Hermes API-key connections that match active replica puts", () => {
    const plan = planSharedCloudProviderReconcile({
      rows: [
        { kind: "cloud_provider_put", providerId: "anthropic" },
        { kind: "cloud_provider_put", providerId: "openai-api" },
        { kind: "cloud_provider_removed", providerId: "openrouter" },
      ],
      configuredApiKeyIds: ["anthropic", "openai-api"],
    });
    expect([...plan.desired].sort()).toEqual(["anthropic", "openai-api"]);
    expect(plan.disconnect).toEqual([]);
  });

  it("disconnects Hermes API-key connections missing from the desired set", () => {
    const plan = planSharedCloudProviderReconcile({
      rows: [
        { kind: "cloud_provider_put", providerId: "anthropic" },
        { kind: "cloud_provider_removed", providerId: "edge0_145b" },
      ],
      configuredApiKeyIds: ["anthropic", "edge0_145b", "custom-ghost"],
    });
    expect([...plan.desired].sort()).toEqual(["anthropic"]);
    expect(plan.disconnect).toEqual(["custom-ghost", "edge0_145b"]);
  });

  it("disconnects unmanaged native custom endpoints that never entered the replica", () => {
    const plan = planSharedCloudProviderReconcile({
      rows: [{ kind: "cloud_provider_put", providerId: "anthropic" }],
      configuredApiKeyIds: ["anthropic", "workstation-edge0"],
    });
    expect(plan.disconnect).toEqual(["workstation-edge0"]);
  });

  it("disconnects every configured API key when the replica has none", () => {
    const plan = planSharedCloudProviderReconcile({
      rows: [],
      configuredApiKeyIds: ["anthropic", "openai-api"],
    });
    expect([...plan.desired]).toEqual([]);
    expect(plan.disconnect).toEqual(["anthropic", "openai-api"]);
  });

  it("ignores duplicate configured ids", () => {
    const plan = planSharedCloudProviderReconcile({
      rows: [{ kind: "cloud_provider_put", providerId: "anthropic" }],
      configuredApiKeyIds: ["openai-api", "openai-api", "anthropic"],
    });
    expect(plan.disconnect).toEqual(["openai-api"]);
  });
});
