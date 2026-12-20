import { motion, useReducedMotion } from "framer-motion";
import { Button, ToggleField } from "@assistant/ui";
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
        <motion.p className="text-[12px] uppercase tracking-[0.14em] text-ink-3" {...reveal}>
          Step {index + 1} of {total}
        </motion.p>
        <motion.h2 className="mt-3 text-[26px] font-normal leading-[1.25] tracking-[-0.02em] text-ink" {...reveal}>
          {firstName ? `${copy.title}, ${firstName}` : copy.title}
        </motion.h2>
        <motion.p className="mt-3 max-w-xl text-[15px] leading-relaxed text-ink-2" {...reveal}>
          {copy.description}
        </motion.p>

        <motion.div className="mt-8 space-y-4" {...reveal}>
          {step === "host" ? (
            <div className="rounded-control border border-border/60 bg-surface/60 p-4">
              <p className="text-sm font-medium text-ink">{hostName ?? "Looking for your Avatar host"}</p>
              <p className="mt-1 text-sm text-ink-2" role="status">{hostStatus}</p>
              {connectionMessage ? <p className="mt-2 text-xs text-ink-3 whitespace-pre-line">{connectionMessage}</p> : null}
              {onOpenSettings ? (
                <Button className="mt-4" type="button" size="sm" variant="secondary" onClick={onOpenSettings}>
                  Open devices
                </Button>
              ) : null}
            </div>
          ) : (
            <div className="rounded-control border border-border/60 bg-surface/60 p-4">
              <ToggleField
                label="Read replies as they arrive"
                selected={autoRead}
                onChange={onAutoReadChange}
              />
              <p className="mt-3 text-xs text-ink-3">
                Speech engines and host voices live under Settings → Voice.
              </p>
            </div>
          )}
        </motion.div>

        <motion.div className="mt-8 flex flex-wrap items-center gap-3" {...reveal}>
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
