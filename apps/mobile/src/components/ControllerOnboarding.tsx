import { motion, useReducedMotion } from "framer-motion";
import { Button, SettingsGroup, ToggleField } from "@assistant/ui";
import {
  CONTROLLER_ONBOARDING_COPY,
  SKIPPABLE_CONTROLLER_STEPS,
  type ControllerOnboardingStepId,
} from "../onboarding/controllerOnboardingSteps.js";

const easing = [0.16, 1, 0.3, 1] as const;

/**
 * Phone/web first-run checklist: confirm an enrolled desktop host, then voice prefs.
 * Hermes install and local model setup stay on the desktop host.
 */
export function ControllerOnboarding({
  step,
  index,
  total,
  canContinue,
  firstName,
  hostName,
  hostStatus,
  connectionMessage,
  autoRead,
  onAutoReadChange,
  onOpenSettings,
  onCompleteStep,
  onSkipStep,
  onFinished,
}: {
  step: ControllerOnboardingStepId;
  index: number;
  total: number;
  canContinue: boolean;
  firstName?: string;
  hostName?: string;
  hostStatus: string;
  connectionMessage?: string;
  autoRead: boolean;
  onAutoReadChange(enabled: boolean): void;
  onOpenSettings?(): void;
  onCompleteStep(step: ControllerOnboardingStepId): void;
  onSkipStep(step: ControllerOnboardingStepId): void;
  onFinished(): void;
}) {
  const reducedMotion = useReducedMotion();
  const copy = CONTROLLER_ONBOARDING_COPY[step];
  const reveal = {
    initial: reducedMotion ? false : { opacity: 0, y: 18, filter: "blur(12px)" },
    animate: { opacity: 1, y: 0, filter: "blur(0px)" },
    transition: { duration: reducedMotion ? 0 : 0.65, ease: easing },
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto" aria-label="Controller setup">
      <div className="mx-auto flex min-h-full w-full max-w-[720px] flex-col justify-center px-4 py-9 sm:px-8">
        <p className="sr-only">Step {index + 1} of {total}</p>
        <motion.img src="/apple-touch-icon.png" alt="" className="mx-auto size-20 rounded-2xl" {...reveal} />
        <motion.h2 className="mt-5 text-center text-[28px] font-semibold leading-tight tracking-[-0.02em] text-ink" {...reveal}>
          {index === 0 && firstName ? `Hi ${firstName}! ` : ""}{copy.title}
        </motion.h2>
        <motion.p className="mx-auto mt-3 max-w-sm text-center text-base text-ink-2" {...reveal}>
          {copy.description}
        </motion.p>

        <motion.div className="mt-8 space-y-4" {...reveal}>
          {step === "host" ? (
            <div className="rounded-xl bg-card p-5 text-center">
              <p className="text-base font-medium text-ink">{hostName ?? "Your computer"}</p>
              <p className="mt-1 text-sm text-ink-2" role="status">{hostStatus}</p>
              {connectionMessage ? <p className="mt-2 text-xs text-ink-3 whitespace-pre-line">{connectionMessage}</p> : null}
              {onOpenSettings ? (
                <Button className="mt-4" type="button" size="sm" variant="secondary" onClick={onOpenSettings}>
                  See devices
                </Button>
              ) : null}
            </div>
          ) : (
            <SettingsGroup>
              <ToggleField label="Read replies aloud" selected={autoRead} onChange={onAutoReadChange} />
            </SettingsGroup>
          )}
        </motion.div>

        <motion.div className="mt-8 flex flex-wrap items-center justify-center gap-3" {...reveal}>
          {SKIPPABLE_CONTROLLER_STEPS.has(step) ? (
            <Button type="button" variant="ghost" onClick={() => onSkipStep(step)}>Skip</Button>
          ) : null}
          <Button
            type="button"
            disabled={!canContinue}
            onClick={() => {
              onCompleteStep(step);
              if (index + 1 >= total) onFinished();
            }}
          >
            {index + 1 >= total ? "Start chatting" : "Continue"}
          </Button>
        </motion.div>
      </div>
    </div>
  );
}
