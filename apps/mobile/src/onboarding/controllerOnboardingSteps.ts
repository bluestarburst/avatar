/** Short first-run checklist for phone/web controllers (no Hermes install). */
export const CONTROLLER_ONBOARDING_STEPS = ["host", "voice"] as const;

export type ControllerOnboardingStepId = (typeof CONTROLLER_ONBOARDING_STEPS)[number];

export type ControllerOnboardingPrefs = {
  version: 1;
  completed: boolean;
  completedSteps: ControllerOnboardingStepId[];
  restartedAt?: string;
};

export const EMPTY_CONTROLLER_ONBOARDING_PREFS: ControllerOnboardingPrefs = {
  version: 1,
  completed: false,
  completedSteps: [],
};

export const SKIPPABLE_CONTROLLER_STEPS = new Set<ControllerOnboardingStepId>(["voice"]);

export function parseControllerOnboardingPrefs(raw: unknown): ControllerOnboardingPrefs {
  if (!raw || typeof raw !== "object") return { ...EMPTY_CONTROLLER_ONBOARDING_PREFS };
  const value = raw as Partial<ControllerOnboardingPrefs>;
  const completedSteps = Array.isArray(value.completedSteps)
    ? value.completedSteps.filter((step): step is ControllerOnboardingStepId =>
      typeof step === "string" && (CONTROLLER_ONBOARDING_STEPS as readonly string[]).includes(step))
    : [];
  return {
    version: 1,
    completed: value.completed === true,
    completedSteps,
    ...(typeof value.restartedAt === "string" ? { restartedAt: value.restartedAt } : {}),
  };
}

export function nextIncompleteControllerStep(prefs: ControllerOnboardingPrefs): ControllerOnboardingStepId | null {
  if (prefs.completed) return null;
  return CONTROLLER_ONBOARDING_STEPS.find(step => !prefs.completedSteps.includes(step)) ?? null;
}

export function withControllerStepComplete(
  prefs: ControllerOnboardingPrefs,
  step: ControllerOnboardingStepId,
): ControllerOnboardingPrefs {
  const completedSteps = prefs.completedSteps.includes(step)
    ? prefs.completedSteps
    : [...prefs.completedSteps, step];
  const done = CONTROLLER_ONBOARDING_STEPS.every(id => completedSteps.includes(id));
  return { ...prefs, completedSteps, completed: done };
}

export function withControllerRestart(
  prefs: ControllerOnboardingPrefs = EMPTY_CONTROLLER_ONBOARDING_PREFS,
): ControllerOnboardingPrefs {
  return {
    version: 1,
    completed: false,
    completedSteps: [],
    restartedAt: new Date().toISOString(),
  };
}

export function shouldShowControllerOnboarding(input: {
  prefs: ControllerOnboardingPrefs;
  hostReady: boolean;
}): boolean {
  if (input.prefs.completed) return false;
  const step = nextIncompleteControllerStep(input.prefs);
  if (!step) return false;
  if (step === "host") return true;
  return input.hostReady;
}

export function canAdvanceFromHost(input: { hostReady: boolean }): boolean {
  return input.hostReady;
}

export const CONTROLLER_ONBOARDING_COPY: Record<ControllerOnboardingStepId, { title: string; description: string }> = {
  host: {
    title: "Connect to your computer",
    description: "Sign in on a desktop that runs Avatar. This phone stays a controller — replies come from that host.",
  },
  voice: {
    title: "Spoken replies",
    description: "Choose whether Avatar reads replies aloud on this device. You can change this later in settings.",
  },
};
