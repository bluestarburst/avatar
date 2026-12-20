import { describe, expect, it } from "vitest";
import { selectHostFromProfilePriority } from "@assistant/core/conversation";

describe("selectHostFromProfilePriority", () => {
  const candidates = [{ deviceId: "dev-mac" }, { deviceId: "dev-win" }];

  it("picks the first available local device from the profile's model priority list", () => {
    const result = selectHostFromProfilePriority({
      candidates,
      currentHostDeviceId: "dev-mac",
      modelConfig: {
        entries: [
          { kind: "local", deviceId: "dev-offline", engine: "llamacpp", model: "big" },
          { kind: "local", deviceId: "dev-win", engine: "llamacpp", model: "qwen4" },
          { kind: "local", deviceId: "dev-mac", engine: "ollama", model: "qwen3" },
        ],
      },
    });
    expect(result).toEqual({ hostDeviceId: "dev-win", matchedPriority: true });
  });

  it("falls back to the next online device in the priority list when the top device is offline", () => {
    const result = selectHostFromProfilePriority({
      candidates: [{ deviceId: "dev-mac" }],
      currentHostDeviceId: "dev-win",
      modelConfig: {
        entries: [
          { kind: "local", deviceId: "dev-win", engine: "llamacpp", model: "qwen4" },
          { kind: "local", deviceId: "dev-mac", engine: "ollama", model: "qwen3" },
        ],
      },
    });
    expect(result).toEqual({ hostDeviceId: "dev-mac", matchedPriority: true });
  });

  it("moves an offline preferred host to the next permitted host in the profile's priority order", () => {
    const result = selectHostFromProfilePriority({
      candidates: [{ deviceId: "dev-mac" }, { deviceId: "dev-win" }],
      agent: { spawnDeviceIds: ["dev-offline", "dev-win", "dev-mac"], modelConfigId: "performance" },
      modelConfig: {
        entries: [
          { kind: "local", deviceId: "dev-offline", engine: "llamacpp", model: "qwen4" },
          { kind: "local", deviceId: "dev-win", engine: "llamacpp", model: "qwen4" },
          { kind: "local", deviceId: "dev-mac", engine: "ollama", model: "qwen3" },
        ],
      },
    });
    expect(result).toEqual({ hostDeviceId: "dev-win", matchedPriority: true });
  });

  it("does not route to a disallowed device or one with no configured model", () => {
    const result = selectHostFromProfilePriority({
      candidates,
      currentHostDeviceId: "dev-mac",
      agent: { spawnDeviceIds: ["dev-offline", "dev-win"], modelConfigId: "default" },
      modelConfig: {
        entries: [{ kind: "local", deviceId: "dev-mac", engine: "ollama", model: "qwen3" }],
      },
    });
    expect(result.hostDeviceId).toBeUndefined();
  });

  it("skips a permitted online host without a matching model", () => {
    expect(selectHostFromProfilePriority({
      candidates,
      agent: { spawnDeviceIds: ["dev-mac", "dev-win"], modelConfigId: "default" },
      modelConfig: { entries: [{ kind: "local", deviceId: "dev-win", engine: "llamacpp", model: "qwen" }] },
    }).hostDeviceId).toBe("dev-win");
  });

  it("keeps the current online host when a cloud model is top priority, or picks the next online local host", () => {
    const kept = selectHostFromProfilePriority({
      candidates,
      currentHostDeviceId: "dev-mac",
      modelConfig: {
        entries: [
          { kind: "cloud", provider: "openrouter", model: "claude" },
          { kind: "local", deviceId: "dev-win", engine: "llamacpp", model: "qwen4" },
        ],
      },
    });
    expect(kept).toEqual({ hostDeviceId: "dev-mac", matchedPriority: true });

    const switched = selectHostFromProfilePriority({
      candidates,
      currentHostDeviceId: "dev-offline",
      modelConfig: {
        entries: [
          { kind: "cloud", provider: "openrouter", model: "claude" },
          { kind: "local", deviceId: "dev-win", engine: "llamacpp", model: "qwen4" },
        ],
      },
    });
    expect(switched).toEqual({ hostDeviceId: "dev-win", matchedPriority: true });
  });

  it("uses explicit profile device order before the config model order", () => {
    expect(selectHostFromProfilePriority({
      candidates,
      agent: { spawnDeviceIds: ["dev-offline", "dev-mac", "dev-win"], modelConfigId: "performance" },
      modelConfig: { entries: [
        { kind: "local", deviceId: "dev-win", engine: "llamacpp", model: "qwen4" },
        { kind: "local", deviceId: "dev-mac", engine: "llamacpp", model: "qwen4" },
      ] },
    })).toEqual({ hostDeviceId: "dev-mac", matchedPriority: true });
  });

  it("falls back cleanly when no model config is loaded yet", () => {
    expect(selectHostFromProfilePriority({
      candidates,
      currentHostDeviceId: "dev-win",
    })).toEqual({ hostDeviceId: "dev-win", matchedPriority: false });
    expect(selectHostFromProfilePriority({
      candidates,
      currentHostDeviceId: "dev-offline",
    })).toEqual({ hostDeviceId: "dev-mac", matchedPriority: false });
    expect(selectHostFromProfilePriority({ candidates: [] }))
      .toEqual({ hostDeviceId: undefined, matchedPriority: false });
  });
});
