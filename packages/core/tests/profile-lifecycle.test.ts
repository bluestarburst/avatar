import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RETIRED_PROFILES, isRetiredConversation, isRetiredStream } from "../src/conversation/profileLifecycle.js";

const source = (path: string) => readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), "utf8");

describe("retired profiles", () => {
  it("are the same list in the conversation store, the app and Hermes", () => {
    const expected = RETIRED_PROFILES.map(({ id, replacedBy, retiredAtSchema }) => [id, replacedBy, retiredAtSchema]);
    const rust = [...source("crates/conversation-store/src/profile_lifecycle.rs").matchAll(
      /RetiredProfile \{\s*id: "([^"]+)",\s*replaced_by: "([^"]+)",\s*retired_at_schema: (\d+),?\s*\}/gu)]
      .map(([, id, replacedBy, schema]) => [id, replacedBy, Number(schema)]);
    const python = /^RETIRED_PROFILES = \((.*)\)$/mu.exec(source("apps/desktop/src-tauri/src/hermes_companion.py"))?.[1] ?? "";
    const hermes = [...python.matchAll(/\('([^']+)', '([^']+)', (\d+)\)/gu)]
      .map(([, id, replacedBy, schema]) => [id, replacedBy, Number(schema)]);
    expect(rust).toEqual(expected);
    expect(hermes).toEqual(expected);
  });

  it("purge no later than the store's schema, so a binary that knows one refuses the database", () => {
    const schema = Number(/const CURRENT_SCHEMA_VERSION: usize = (\d+);/u.exec(source("crates/conversation-store/src/lib.rs"))?.[1]);
    for (const profile of RETIRED_PROFILES) {
      expect(profile.retiredAtSchema).toBeLessThanOrEqual(schema);
      expect(RETIRED_PROFILES.some(retired => retired.id === profile.replacedBy)).toBe(false);
    }
  });

  it("cover the profile's own thread and every task under it, and nothing else", () => {
    expect(isRetiredConversation("assistant-teto")).toBe(true);
    expect(isRetiredStream("thread:assistant-teto:task:abc:task:def")).toBe(true);
    expect(isRetiredConversation("assistant-companion")).toBe(false);
    expect(isRetiredConversation("assistant-teto-copy")).toBe(false);
    expect(isRetiredStream("assistant-teto")).toBe(false);
  });
});
