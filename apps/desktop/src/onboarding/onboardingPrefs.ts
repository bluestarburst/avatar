import {
  EMPTY_ONBOARDING_PREFS,
  parseOnboardingPrefs,
  withRestart,
  type OnboardingPrefs,
} from "./onboardingSteps.js";

export const ONBOARDING_STORAGE_KEY = "assistant.desktop.onboarding.v1";

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function storage(): StorageLike | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readOnboardingPrefs(store: StorageLike | null = storage()): OnboardingPrefs {
  if (!store) return { ...EMPTY_ONBOARDING_PREFS };
  try {
    const raw = store.getItem(ONBOARDING_STORAGE_KEY);
    if (!raw) return { ...EMPTY_ONBOARDING_PREFS };
    return parseOnboardingPrefs(JSON.parse(raw));
  } catch {
    return { ...EMPTY_ONBOARDING_PREFS };
  }
}

export function writeOnboardingPrefs(prefs: OnboardingPrefs, store: StorageLike | null = storage()): OnboardingPrefs {
  const next = parseOnboardingPrefs(prefs);
  try {
    store?.setItem(ONBOARDING_STORAGE_KEY, JSON.stringify(next));
  } catch { /* storage is optional */ }
  return next;
}

export function restartOnboarding(store: StorageLike | null = storage()): OnboardingPrefs {
  return writeOnboardingPrefs(withRestart(readOnboardingPrefs(store)), store);
}
