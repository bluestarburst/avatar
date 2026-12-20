import { describe, expect, it } from "vitest";
import {
  AVATAR_LLAMA_DEFAULTS_KEY,
  readAvatarLlamaDefault,
  writeAvatarLlamaDefault,
} from "../src/settings/avatarLlamaDefaults.js";

function memoryStore(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear() { data.clear(); },
    getItem(key) { return data.has(key) ? data.get(key)! : null; },
    key(index) { return [...data.keys()][index] ?? null; },
    removeItem(key) { data.delete(key); },
    setItem(key, value) { data.set(key, String(value)); },
  };
}

describe("avatarLlamaDefaults", () => {
  it("stores an explicit override per hardware tier and leaves other tiers alone", () => {
    const store = memoryStore();
    expect(readAvatarLlamaDefault("gpu-24", store)).toBeUndefined();
    writeAvatarLlamaDefault("gpu-24", {
      contextTokens: 65_536, kvCacheType: "q4_0", draftMode: "off",
    }, store);
    expect(readAvatarLlamaDefault("gpu-24", store)).toEqual({
      contextTokens: 65_536, kvCacheType: "q4_0", draftMode: "off",
    });
    writeAvatarLlamaDefault("unified-32-36", {
      contextTokens: 262_144, draftMode: "auto", draftTokens: 3,
    }, store);
    expect(readAvatarLlamaDefault("gpu-24", store)).toEqual({
      contextTokens: 65_536, kvCacheType: "q4_0", draftMode: "off",
    });
    expect(readAvatarLlamaDefault("unified-32-36", store)).toEqual({
      contextTokens: 262_144, draftMode: "auto", draftTokens: 3,
    });
    writeAvatarLlamaDefault("gpu-24", null, store);
    expect(readAvatarLlamaDefault("gpu-24", store)).toBeUndefined();
    expect(readAvatarLlamaDefault("unified-32-36", store)).toBeDefined();
    expect(JSON.parse(store.getItem(AVATAR_LLAMA_DEFAULTS_KEY)!)).toEqual({
      "unified-32-36": { contextTokens: 262_144, draftMode: "auto", draftTokens: 3 },
    });
  });

  it("ignores invalid stored values instead of inventing a default", () => {
    const store = memoryStore();
    store.setItem(AVATAR_LLAMA_DEFAULTS_KEY, JSON.stringify({ "gpu-24": { contextTokens: "nope", draftTokens: 0 } }));
    expect(readAvatarLlamaDefault("gpu-24", store)).toBeUndefined();
  });
});
