import { useCallback, useEffect, useMemo, useState } from "react";
import {
  canAdvanceFromHost,
  CONTROLLER_ONBOARDING_STEPS,
  nextIncompleteControllerStep,
  shouldShowControllerOnboarding,
  SKIPPABLE_CONTROLLER_STEPS,
  withControllerStepComplete,
  type ControllerOnboardingPrefs,
  type ControllerOnboardingStepId,
} from "./controllerOnboardingSteps.js";
import {
  CONTROLLER_ONBOARDING_STORAGE_KEY,
  readControllerOnboardingPrefs,
  restartControllerOnboarding,
  writeControllerOnboardingPrefs,
} from "./controllerOnboardingPrefs.js";

export function useControllerOnboarding(input: {
  hostReady: boolean;
  /** Deterministic builds and e2e skip the walkthrough. */
  disabled?: boolean;
}) {
  const [prefs, setPrefs] = useState<ControllerOnboardingPrefs>(() => readControllerOnboardingPrefs());

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === CONTROLLER_ONBOARDING_STORAGE_KEY) setPrefs(readControllerOnboardingPrefs());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const save = useCallback((next: ControllerOnboardingPrefs) => {
    setPrefs(writeControllerOnboardingPrefs(next));
  }, []);

  const step = useMemo(() => nextIncompleteControllerStep(prefs), [prefs]);
  const active = !input.disabled && shouldShowControllerOnboarding({
    prefs,
    hostReady: input.hostReady,
  });
  const index = step ? CONTROLLER_ONBOARDING_STEPS.indexOf(step) : -1;

  const completeStep = useCallback((id: ControllerOnboardingStepId) => {
    save(withControllerStepComplete(prefs, id));
  }, [prefs, save]);

  const skipStep = useCallback((id: ControllerOnboardingStepId) => {
    if (!SKIPPABLE_CONTROLLER_STEPS.has(id)) return;
    save(withControllerStepComplete(prefs, id));
  }, [prefs, save]);

  const completeAll = useCallback(() => {
    save({
      version: 1,
      completed: true,
      completedSteps: [...CONTROLLER_ONBOARDING_STEPS],
      restartedAt: prefs.restartedAt,
    });
  }, [prefs.restartedAt, save]);

  const restart = useCallback(() => {
    setPrefs(restartControllerOnboarding());
  }, []);

  const canContinue = step === "host"
    ? canAdvanceFromHost({ hostReady: input.hostReady })
    : Boolean(step);

  return {
    prefs,
    step,
    index,
    total: CONTROLLER_ONBOARDING_STEPS.length,
    active,
    canContinue,
    completeStep,
    skipStep,
    completeAll,
    restart,
  };
}
