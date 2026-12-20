import { describe, expect, it } from "vitest";
import {
  acceptHostAuthorityClaim,
  claimHostAuthority,
  describeHostSuggestion,
  deviceStateHeads,
  mergeDeviceState,
  outboxTargetsCurrentHost,
  portableSkillHeads,
  skillAvailabilityLabel,
  skillCanInstall,
  suggestAssistantHost,
  type AssistantDeviceCapabilities,
  type DeviceStateSnapshot,
} from "../src/conversation/deviceState.js";

const caps = (
  partial: Partial<AssistantDeviceCapabilities> & Pick<AssistantDeviceCapabilities, "vramClass" | "hermesReady">,
): AssistantDeviceCapabilities => ({
  version: 1,
  os: "darwin",
  cpu: "test",
  cpuThreads: 8,
  ramGiB: 16,
  gpu: "unknown",
  power: "ac",
  alwaysOn: true,
  localModelReady: false,
  ...partial,
});

function snapshot(
  accountId: string,
  entries: DeviceStateSnapshot["entries"],
  authority: DeviceStateSnapshot["authority"] = null,
): DeviceStateSnapshot {
  return { version: 1, accountId, entries, authority };
}

describe("device state merge", () => {
  it("merges diverged histories deterministically without dropping facts", () => {
    const left = snapshot("acct", [{
      entryId: "a1",
      key: "memory:pref",
      deviceId: "mac",
      observedAt: "2026-11-11T00:00:00.000Z",
      parents: [],
      value: { kind: "memory", provider: "hermes.curated", profile: "default", text: "likes dark mode" },
    }, {
      entryId: "a2",
      key: "memory:pref",
      deviceId: "mac",
      observedAt: "2026-11-11T01:00:00.000Z",
      parents: ["a1"],
      value: { kind: "user", profile: "default", text: "name is Morgan" },
    }]);
    const right = snapshot("acct", [{
      entryId: "b1",
      key: "memory:goal",
      deviceId: "win",
      observedAt: "2026-11-11T00:30:00.000Z",
      parents: [],
      value: { kind: "memory", provider: "hermes.curated", profile: "default", text: "ship host roles" },
    }, {
      entryId: "a1",
      key: "memory:pref",
      deviceId: "mac",
      observedAt: "2026-11-11T00:00:00.000Z",
      parents: [],
      value: { kind: "memory", provider: "hermes.curated", profile: "default", text: "likes dark mode" },
    }]);

    const merged = mergeDeviceState(left, right);
    const again = mergeDeviceState(right, left);
    expect(merged).toEqual(again);
    expect(merged.entries.map((entry) => entry.entryId)).toEqual(["a1", "a2", "b1"]);
    expect(deviceStateHeads(merged).map((entry) => entry.entryId).sort()).toEqual(["a2", "b1"]);
  });

  it("rejects conflicting immutable identities and foreign parents", () => {
    const base = snapshot("acct", [{
      entryId: "a1",
      key: "k",
      deviceId: "mac",
      observedAt: "2026-11-11T00:00:00.000Z",
      parents: [],
      value: { kind: "user", profile: "default", text: "one" },
    }]);
    expect(() => mergeDeviceState(base, snapshot("acct", [{
      ...base.entries[0]!,
      value: { kind: "user", profile: "default", text: "two" },
    }]))).toThrow(/Conflicting immutable/);
    expect(() => mergeDeviceState(base, snapshot("acct", [{
      entryId: "a2",
      key: "other",
      deviceId: "mac",
      observedAt: "2026-11-11T00:00:00.000Z",
      parents: ["a1"],
      value: null,
    }]))).toThrow(/Missing or foreign/);
  });

  it("keeps the higher host-authority generation during merge", () => {
    const older = snapshot("acct", [], { generation: 1, deviceId: "mac", claimId: "c1" });
    const newer = snapshot("acct", [], { generation: 2, deviceId: "win", claimId: "c2" });
    expect(mergeDeviceState(older, newer).authority).toEqual(newer.authority);
    expect(mergeDeviceState(newer, older).authority).toEqual(newer.authority);
  });
});

describe("host authority fencing", () => {
  it("accepts only a strictly newer claim from the expected device", () => {
    const current = claimHostAuthority(null, "mac", "c1");
    const next = claimHostAuthority(current, "win", "c2");
    expect(acceptHostAuthorityClaim(current, next, "win")).toEqual(next);
    expect(() => acceptHostAuthorityClaim(current, current, "mac")).toThrow(/Stale host handoff/);
    expect(() => acceptHostAuthorityClaim(current, next, "mac")).toThrow(/Stale host handoff/);
    expect(() => acceptHostAuthorityClaim(next, current, "mac")).toThrow(/Stale host handoff/);
  });

  it("keeps outbox envelopes fenced to the enrolled host epoch", () => {
    const host = { hostDeviceId: "win", enrollmentEpoch: "enroll-1", hostEpoch: "host-1" };
    expect(outboxTargetsCurrentHost({
      targetDeviceId: "win",
      pairingEpoch: "enroll-1",
      hostEpoch: "host-1",
    }, host)).toBe(true);
    expect(outboxTargetsCurrentHost({
      targetDeviceId: "win",
      pairingEpoch: "enroll-1",
      hostEpoch: "host-2",
    }, host)).toBe(false);
    expect(outboxTargetsCurrentHost({
      targetDeviceId: "mac",
      pairingEpoch: "enroll-1",
      hostEpoch: "host-1",
    }, host)).toBe(false);
  });
});

describe("skill portability", () => {
  it("installs only portable packages and labels local availability", () => {
    const portable = {
      kind: "skill" as const,
      profile: "default",
      name: "notes",
      portability: { kind: "portable" as const },
      files: { "SKILL.md": "---\nname: notes\n---\n" },
    };
    const osSkill = {
      kind: "skill" as const,
      profile: "default",
      name: "macos-keychain",
      portability: { kind: "os" as const, os: "darwin" as const },
      files: null,
    };
    const deviceSkill = {
      kind: "skill" as const,
      profile: "default",
      name: "rtx-local",
      portability: { kind: "device" as const, deviceId: "win" },
      files: null,
    };
    expect(skillCanInstall(portable)).toBe(true);
    expect(skillCanInstall(osSkill)).toBe(false);
    expect(skillAvailabilityLabel(osSkill, { os: "darwin", deviceId: "mac" }))
      .toMatch(/this darwin device/);
    expect(skillAvailabilityLabel(deviceSkill, { os: "darwin", deviceId: "mac" }))
      .toBe("available on win");

    const state = snapshot("acct", [{
      entryId: "s1",
      key: "skill:notes",
      deviceId: "mac",
      observedAt: "2026-11-11T00:00:00.000Z",
      parents: [],
      value: portable,
    }, {
      entryId: "s2",
      key: "skill:os",
      deviceId: "mac",
      observedAt: "2026-11-11T00:00:00.000Z",
      parents: [],
      value: osSkill,
    }]);
    expect(portableSkillHeads(state).map((entry) => entry.entryId)).toEqual(["s1"]);
  });
});

describe("host suggestion", () => {
  it("defaults to the most capable always-on Hermes-ready device", () => {
    const laptop = {
      deviceId: "mac",
      displayName: "MacBook",
      assistantCapabilities: caps({
        hermesReady: true,
        alwaysOn: false,
        power: "battery",
        vramClass: "shared",
        gpu: "Apple M-series",
        ramGiB: 32,
      }),
    };
    const tower = {
      deviceId: "win",
      displayName: "Windows-Host",
      assistantCapabilities: caps({
        hermesReady: true,
        alwaysOn: true,
        power: "ac",
        vramClass: "24plus",
        gpu: "4090",
        ramGiB: 64,
        cpuThreads: 24,
      }),
    };
    expect(suggestAssistantHost([laptop, tower])?.deviceId).toBe("win");
    expect(describeHostSuggestion(tower)).toBe("Windows-Host has a 4090; host there?");
  });
});
