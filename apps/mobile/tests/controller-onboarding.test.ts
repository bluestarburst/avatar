import { describe, expect, it } from "vitest";
import {
  canAdvanceFromHost,
  CONTROLLER_ONBOARDING_STEPS,
  nextIncompleteControllerStep,
  parseControllerOnboardingPrefs,
  shouldShowControllerOnboarding,
  withControllerStepComplete,
} from "../src/onboarding/controllerOnboardingSteps.js";

describe("controller onboarding", () => {
  it("orders host then voice and never includes host-only install steps", () => {
    expect([...CONTROLLER_ONBOARDING_STEPS]).toEqual(["host", "voice"]);
  });

  it("advances from host only when an enrolled computer is ready", () => {
    expect(canAdvanceFromHost({ hostReady: false })).toBe(false);
    expect(canAdvanceFromHost({ hostReady: true })).toBe(true);
  });

  it("keeps showing until prefs mark completion", () => {
    const prefs = parseControllerOnboardingPrefs({});
    expect(nextIncompleteControllerStep(prefs)).toBe("host");
    expect(shouldShowControllerOnboarding({ prefs, hostReady: false })).toBe(true);
    const afterHost = withControllerStepComplete(prefs, "host");
    expect(nextIncompleteControllerStep(afterHost)).toBe("voice");
    expect(shouldShowControllerOnboarding({ prefs: afterHost, hostReady: false })).toBe(false);
    expect(shouldShowControllerOnboarding({ prefs: afterHost, hostReady: true })).toBe(true);
    const done = withControllerStepComplete(afterHost, "voice");
    expect(done.completed).toBe(true);
    expect(shouldShowControllerOnboarding({ prefs: done, hostReady: true })).toBe(false);
  });
});
