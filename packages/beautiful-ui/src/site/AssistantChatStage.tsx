import type { ReactNode } from "react";
import { WelcomeConversation } from "./WelcomeConversation.js";

/**
 * Shared chat column for desktop and mobile/web controllers.
 * Hosts welcome, empty, or transcript children inside IceCreamHarness.
 */
export function AssistantChatStage({
  mode,
  firstName,
  composer,
  approval,
  ready,
  onSuggestion,
  onOpenTimeline,
  timelineLabel,
  notice,
  empty,
  children,
}: {
  mode: "welcome" | "empty" | "history";
  firstName?: string;
  composer: ReactNode;
  approval?: ReactNode;
  ready: boolean;
  onSuggestion?(text: string): void;
  onOpenTimeline?(): void;
  timelineLabel?: string;
  notice?: ReactNode;
  /** Controller empty state while waiting for a host (mobile). */
  empty?: ReactNode;
  children?: ReactNode;
}) {
  if (mode === "welcome") {
    return <WelcomeConversation
      firstName={firstName}
      composer={composer}
      approval={approval ?? null}
      ready={ready}
      onSuggestion={text => onSuggestion?.(text)}
      onOpenTimeline={() => onOpenTimeline?.()}
      timelineLabel={timelineLabel}
      notice={notice}
    />;
  }
  if (mode === "empty") {
    return <>{notice}{empty}</>;
  }
  return <>{notice}{children}</>;
}
