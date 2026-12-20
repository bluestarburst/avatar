import { describe, expect, it } from "vitest";
import {
  DEFAULT_DYNAMIC_FLOORS,
  chooseRoute,
  type RouteCandidate,
} from "../src/conversation/workspaceClient.js";
import {
  describeQwenAutoSetup,
  planQwenAutoSetup,
  type AutoSetupStep,
  type LocalHardware,
} from "../src/harness-fleet/index.js";

const GIB = 1024 ** 3;

const HOSTS: Array<{ name: string; hardware: LocalHardware; freeBytes: number; expectedPrimary: string; expectedBackups: string[] }> = [
  {
    name: "RTX 4090 24 GB",
    hardware: { memoryKind: "dedicated", gpuMemoryBytes: 24 * GIB, totalMemoryBytes: 64 * GIB },
    freeBytes: 18 * GIB,
    expectedPrimary: "qwen4-35b-a3b",
    expectedBackups: ["qwen3.8-27b", "qwen3.5-4b"],
  },
  {
    name: "Apple 64 GB unified",
    hardware: { memoryKind: "unified", totalMemoryBytes: 64 * GIB },
    freeBytes: 48 * GIB,
    expectedPrimary: "qwen4-35b-a3b",
    expectedBackups: ["qwen3.8-27b", "qwen3.5-4b"],
  },
  {
    name: "16 GB discrete GPU",
    hardware: { memoryKind: "dedicated", gpuMemoryBytes: 16 * GIB, totalMemoryBytes: 32 * GIB },
    freeBytes: 12 * GIB,
    expectedPrimary: "qwen3.8-27b",
    expectedBackups: ["qwen3.5-4b"],
  },
  {
    name: "12 GB discrete GPU",
    hardware: { memoryKind: "dedicated", gpuMemoryBytes: 12 * GIB, totalMemoryBytes: 32 * GIB },
    freeBytes: 8 * GIB,
    expectedPrimary: "qwen3.5-4b",
    expectedBackups: [],
  },
  {
    name: "12 GB unified laptop",
    hardware: { memoryKind: "unified", totalMemoryBytes: 12 * GIB },
    freeBytes: 8 * GIB,
    expectedPrimary: "qwen3.5-4b",
    expectedBackups: [],
  },
];

function candidates(steps: readonly AutoSetupStep[]): RouteCandidate<AutoSetupStep>[] {
  return steps.map((step) => ({
    entry: step,
    needBytes: step.needBytes,
    performance: {
      firstTokenMs: step.familyId === "qwen3.5-4b" ? 250 : 450,
      tokensPerSecond: step.familyId === "qwen3.5-4b" ? 80 : 50,
      contextTokens: step.contextTokens,
    },
  }));
}

describe("Qwen Auto set up E2E", () => {
  it.each(HOSTS)("plans $name with a Qwen primary and memory backups", ({ hardware, expectedPrimary, expectedBackups }) => {
    const plan = planQwenAutoSetup(hardware)!;
    expect(plan.steps[0]).toMatchObject({ role: "primary", familyId: expectedPrimary });
    expect(plan.steps.filter((step) => step.role === "backup").map((step) => step.familyId)).toEqual(expectedBackups);
    expect(plan.steps.every((step) => step.familyId.startsWith("qwen"))).toBe(true);
    expect(describeQwenAutoSetup(plan)).toContain(plan.steps[0]!.label.split(" ")[0]!);
  });

  it("routes the Auto ladder down to a backup when the primary no longer fits", () => {
    const plan = planQwenAutoSetup({
      memoryKind: "dedicated",
      gpuMemoryBytes: 24 * GIB,
      totalMemoryBytes: 64 * GIB,
    })!;
    const rows = candidates(plan.steps);
    expect(chooseRoute({ candidates: rows, freeBytes: 18 * GIB, floors: DEFAULT_DYNAMIC_FLOORS, nowMs: 0 }))
      .toEqual({ index: 0, reason: "fits" });
    // Another app takes most of the card: Qwen4's ~4 GB footprint and Qwen3.8 no longer fit.
    const down = chooseRoute({ candidates: rows, freeBytes: 3.8 * GIB, floors: DEFAULT_DYNAMIC_FLOORS, nowMs: 1_000 });
    expect(rows[down!.index]!.entry.familyId).toBe("qwen3.5-4b");
    expect(down!.reason).toMatch(/fits|floor/);
  });

  it("keeps Auto set up Qwen-only even when stronger non-Qwen families exist in the catalog", () => {
    for (const { hardware } of HOSTS) {
      const plan = planQwenAutoSetup(hardware)!;
      expect(plan.steps.some((step) => /bonsai|inkling|gemma|nemotron|ling/i.test(step.familyId))).toBe(false);
    }
  });
});
