/** First-run walkthrough steps shown in the main chat canvas. */
export const ONBOARDING_STEPS = [
  "install",
  "models",
  "defaults",
  "account",
  "voice",
] as const;

export type OnboardingStepId = (typeof ONBOARDING_STEPS)[number];

export type OnboardingPrefs = {
  version: 1;
  completed: boolean;
  /** Highest step the user finished or skipped (exclusive of current). */
  completedSteps: OnboardingStepId[];
  restartedAt?: string;
};

export const EMPTY_ONBOARDING_PREFS: OnboardingPrefs = {
  version: 1,
  completed: false,
  completedSteps: [],
};

/** Steps that may be skipped without a ready model route. */
export const SKIPPABLE_STEPS = new Set<OnboardingStepId>(["account", "voice"]);

export function parseOnboardingPrefs(raw: unknown): OnboardingPrefs {
  if (!raw || typeof raw !== "object") return { ...EMPTY_ONBOARDING_PREFS };
  const value = raw as Partial<OnboardingPrefs>;
  const completedSteps = Array.isArray(value.completedSteps)
    ? value.completedSteps.filter((step): step is OnboardingStepId =>
      typeof step === "string" && (ONBOARDING_STEPS as readonly string[]).includes(step))
    : [];
  return {
    version: 1,
    completed: value.completed === true,
    completedSteps,
    ...(typeof value.restartedAt === "string" ? { restartedAt: value.restartedAt } : {}),
  };
}

export function nextIncompleteStep(prefs: OnboardingPrefs): OnboardingStepId | null {
  if (prefs.completed) return null;
  return ONBOARDING_STEPS.find(step => !prefs.completedSteps.includes(step)) ?? null;
}

export function withStepComplete(prefs: OnboardingPrefs, step: OnboardingStepId): OnboardingPrefs {
  const completedSteps = prefs.completedSteps.includes(step)
    ? prefs.completedSteps
    : [...prefs.completedSteps, step];
  const done = ONBOARDING_STEPS.every(id => completedSteps.includes(id));
  return { ...prefs, completedSteps, completed: done };
}

export function withRestart(prefs: OnboardingPrefs = EMPTY_ONBOARDING_PREFS): OnboardingPrefs {
  return {
    version: 1,
    completed: false,
    completedSteps: [],
    restartedAt: new Date().toISOString(),
  };
}

/**
 * Whether the chat canvas should show the walkthrough instead of history/welcome.
 * Complete prefs hide it even if Hermes is still catching up after a finished tour.
 * Incomplete prefs always show it on chat until the user finishes or skips remaining optional steps after models are ready.
 */
export function shouldShowOnboarding(input: {
  prefs: OnboardingPrefs;
  hermesReady: boolean;
  modelReady: boolean;
  setupRunning: boolean;
}): boolean {
  if (input.prefs.completed) return false;
  const step = nextIncompleteStep(input.prefs);
  if (!step) return false;
  // Keep showing until marked complete, including while install/models catch up.
  if (step === "install" || step === "models" || step === "defaults") return true;
  // Optional steps: only keep the walkthrough when Hermes + models are ready enough to chat.
  return input.hermesReady && input.modelReady && !input.setupRunning;
}

export function canAdvanceFromInstall(input: { hermesReady: boolean; setupRunning: boolean; setupError: boolean }): boolean {
  return input.hermesReady && !input.setupRunning && !input.setupError;
}

export function canAdvanceFromModels(input: { modelReady: boolean }): boolean {
  return input.modelReady;
}

export const ONBOARDING_STEP_COPY: Record<OnboardingStepId, { title: string; description: string }> = {
  install: {
    title: "Getting Avatar ready",
    description: "Avatar is installing what it needs and checking what this computer can do. There is nothing to choose.",
  },
  models: {
    title: "Let’s set up your AI",
    description: "Avatar picks what suits this computer and leaves room for your other apps. Your chats stay on your devices.",
  },
  defaults: {
    title: "Finishing up",
    description: "Avatar is saving the recommended settings. You can change any of them later in Settings.",
  },
  account: {
    title: "Reach your other computers",
    description: "Optional. Sign in to use Avatar on this computer from your phone or another computer.",
  },
  voice: {
    title: "Spoken replies",
    description: "Optional. Avatar can read its replies aloud. Skip this if you prefer reading.",
  },
};
