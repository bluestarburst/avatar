import { describe, expect, it } from "vitest";
import {
  AVATAR_SETTINGS_CATALOG,
  avatarSettingsSectionIds,
  resolveAvatarSettingsSectionAlias,
} from "../src/avatarSettingsCatalog.js";

describe("avatarSettingsCatalog", () => {
  it("keeps desktop and mobile section ids disjoint only for host-only surfaces", () => {
    const desktop = new Set(avatarSettingsSectionIds("desktop"));
    const mobile = new Set(avatarSettingsSectionIds("mobile"));
    const web = new Set(avatarSettingsSectionIds("web"));

    expect(desktop.has("runtimes")).toBe(true);
    expect(desktop.has("character")).toBe(true);
    expect(desktop.has("developerApi")).toBe(true);
    expect(mobile.has("runtimes")).toBe(false);
    expect(mobile.has("character")).toBe(false);
    expect(mobile.has("developerApi")).toBe(false);

    for (const id of ["permissions", "communications"] as const) {
      expect(desktop.has(id)).toBe(true);
      expect(mobile.has(id)).toBe(false);
    }

    for (const id of ["appearance", "voice", "models", "devices", "account", "updates"] as const) {
      expect(desktop.has(id)).toBe(true);
      expect(mobile.has(id)).toBe(true);
      expect(web.has(id)).toBe(true);
    }

    expect([...web].sort()).toEqual([...mobile].sort());
  });

  it("lists every catalog row exactly once across platforms", () => {
    const ids = AVATAR_SETTINGS_CATALOG.map(section => section.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("resolves deep-link aliases to catalog ids", () => {
    expect(resolveAvatarSettingsSectionAlias("profiles")).toBe("models");
    expect(resolveAvatarSettingsSectionAlias("installations")).toBe("runtimes");
    expect(resolveAvatarSettingsSectionAlias("developer")).toBe("developerApi");
    expect(resolveAvatarSettingsSectionAlias("personality")).toBe("character");
    expect(resolveAvatarSettingsSectionAlias("approvals")).toBe("permissions");
    expect(resolveAvatarSettingsSectionAlias("workspace")).toBe("permissions");
    expect(resolveAvatarSettingsSectionAlias("discord")).toBe("communications");
    expect(resolveAvatarSettingsSectionAlias("voice")).toBe("voice");
  });
});
