import { describe, expect, it } from "vitest";
import {
  canAdvanceFromInstall,
  canAdvanceFromModels,
  nextIncompleteStep,
  ONBOARDING_STEPS,
  parseOnboardingPrefs,
  shouldShowOnboarding,
  withRestart,
  withStepComplete,
} from "../src/onboarding/onboardingSteps.js";
import { readOnboardingPrefs, writeOnboardingPrefs } from "../src/onboarding/onboardingPrefs.js";

describe("onboarding steps", () => {
  it("starts at install and advances through every step", () => {
    let prefs = parseOnboardingPrefs(null);
    expect(nextIncompleteStep(prefs)).toBe("install");
    expect(shouldShowOnboarding({ prefs, hermesReady: false, modelReady: false, setupRunning: true })).toBe(true);

    prefs = withStepComplete(prefs, "install");
    expect(nextIncompleteStep(prefs)).toBe("models");
    expect(canAdvanceFromModels({ modelReady: false })).toBe(false);
    expect(canAdvanceFromModels({ modelReady: true })).toBe(true);

    for (const step of ONBOARDING_STEPS.slice(1)) {
      prefs = withStepComplete(prefs, step);
    }
    expect(prefs.completed).toBe(true);
    expect(nextIncompleteStep(prefs)).toBeNull();
    expect(shouldShowOnboarding({ prefs, hermesReady: true, modelReady: true, setupRunning: false })).toBe(false);
  });

  it("allows continue after Hermes is ready and setup is idle", () => {
    expect(canAdvanceFromInstall({ hermesReady: true, setupRunning: false, setupError: false })).toBe(true);
    expect(canAdvanceFromInstall({ hermesReady: true, setupRunning: true, setupError: false })).toBe(false);
    expect(canAdvanceFromInstall({ hermesReady: false, setupRunning: false, setupError: false })).toBe(false);
    expect(canAdvanceFromInstall({ hermesReady: true, setupRunning: false, setupError: true })).toBe(false);
  });

  it("restarts by clearing completion", () => {
    const done = withStepComplete(parseOnboardingPrefs(null), "install");
    const restarted = withRestart(done);
    expect(restarted.completed).toBe(false);
    expect(restarted.completedSteps).toEqual([]);
    expect(restarted.restartedAt).toBeTruthy();
  });

  it("round-trips prefs through storage", () => {
    const store = new Map<string, string>();
    const fake = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
    };
    writeOnboardingPrefs({
      version: 1,
      completed: true,
      completedSteps: [...ONBOARDING_STEPS],
    }, fake);
    expect(readOnboardingPrefs(fake).completed).toBe(true);
    expect(readOnboardingPrefs(fake).completedSteps).toHaveLength(ONBOARDING_STEPS.length);
  });
});
