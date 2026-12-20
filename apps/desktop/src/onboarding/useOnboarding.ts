import { useCallback, useEffect, useMemo, useState } from "react";
import {
  canAdvanceFromInstall,
  canAdvanceFromModels,
  nextIncompleteStep,
  ONBOARDING_STEPS,
  SKIPPABLE_STEPS,
  shouldShowOnboarding,
  withStepComplete,
  type OnboardingPrefs,
  type OnboardingStepId,
} from "./onboardingSteps.js";
import { readOnboardingPrefs, restartOnboarding, writeOnboardingPrefs } from "./onboardingPrefs.js";

export function useOnboarding(input: {
  hermesReady: boolean;
  modelReady: boolean;
  setupRunning: boolean;
  setupError: boolean;
  /** Deterministic builds and e2e skip the walkthrough. */
  disabled?: boolean;
}) {
  const [prefs, setPrefs] = useState<OnboardingPrefs>(() => readOnboardingPrefs());

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === "assistant.desktop.onboarding.v1") setPrefs(readOnboardingPrefs());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const save = useCallback((next: OnboardingPrefs) => {
    setPrefs(writeOnboardingPrefs(next));
  }, []);

  const step = useMemo(() => nextIncompleteStep(prefs), [prefs]);
  const active = !input.disabled && shouldShowOnboarding({
    prefs,
    hermesReady: input.hermesReady,
    modelReady: input.modelReady,
    setupRunning: input.setupRunning,
  });
  const index = step ? ONBOARDING_STEPS.indexOf(step) : -1;

  const completeStep = useCallback((id: OnboardingStepId) => {
    save(withStepComplete(prefs, id));
  }, [prefs, save]);

  const skipStep = useCallback((id: OnboardingStepId) => {
    if (!SKIPPABLE_STEPS.has(id)) return;
    save(withStepComplete(prefs, id));
  }, [prefs, save]);

  const completeAll = useCallback(() => {
    save({
      version: 1,
      completed: true,
      completedSteps: [...ONBOARDING_STEPS],
      restartedAt: prefs.restartedAt,
    });
  }, [prefs.restartedAt, save]);

  const restart = useCallback(() => {
    setPrefs(restartOnboarding());
  }, []);

  const canContinue = step === "install"
    ? canAdvanceFromInstall({
      hermesReady: input.hermesReady,
      setupRunning: input.setupRunning,
      setupError: input.setupError,
    })
    : step === "models"
      ? canAdvanceFromModels({ modelReady: input.modelReady })
      : step === "defaults"
        ? input.hermesReady && input.modelReady
        : Boolean(step);

  return {
    prefs,
    active,
    step,
    index,
    total: ONBOARDING_STEPS.length,
    canContinue,
    completeStep,
    skipStep,
    completeAll,
    restart,
  };
}
