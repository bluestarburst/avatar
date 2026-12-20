import {
  EMPTY_CONTROLLER_ONBOARDING_PREFS,
  parseControllerOnboardingPrefs,
  withControllerRestart,
  type ControllerOnboardingPrefs,
} from "./controllerOnboardingSteps.js";

export const CONTROLLER_ONBOARDING_STORAGE_KEY = "assistant.mobile.onboarding.v1";

export function readControllerOnboardingPrefs(): ControllerOnboardingPrefs {
  try {
    const raw = globalThis.localStorage?.getItem(CONTROLLER_ONBOARDING_STORAGE_KEY);
    if (!raw) return { ...EMPTY_CONTROLLER_ONBOARDING_PREFS };
    return parseControllerOnboardingPrefs(JSON.parse(raw));
  } catch {
    return { ...EMPTY_CONTROLLER_ONBOARDING_PREFS };
  }
}

export function writeControllerOnboardingPrefs(prefs: ControllerOnboardingPrefs): ControllerOnboardingPrefs {
  try {
    globalThis.localStorage?.setItem(CONTROLLER_ONBOARDING_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Prefs are best-effort on restricted webviews.
  }
  return prefs;
}

export function restartControllerOnboarding(): ControllerOnboardingPrefs {
  return writeControllerOnboardingPrefs(withControllerRestart(readControllerOnboardingPrefs()));
}
