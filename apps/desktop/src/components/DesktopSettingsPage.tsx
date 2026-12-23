import type { ReactNode } from "react";
import {
  buildAvatarSettingsDestinations,
  resolveAvatarSettingsSectionAlias,
} from "@assistant/ui";
import { SettingsLayout } from "../design/index.js";
import { AppearanceSettings } from "./AppearanceSettings.js";

/**
 * Desktop settings assemble host content into the shared Avatar settings catalog
 * so section ids stay aligned with mobile/web controllers.
 */
export function DesktopSettingsPage({ onClose, providers, models, runtimes, character, voice, updates, account, devices, developerApi, initialSection }: {
  onClose(): void;
  approvals?: ReactNode;
  communications?: ReactNode;
  initialSection?: string;
  providers?: ReactNode;
  models: ReactNode;
  runtimes: ReactNode;
  /** @deprecated Merged into `models`. */
  configs?: ReactNode;
  character?: ReactNode;
  voice: ReactNode;
  workspace?: ReactNode;
  developerApi?: ReactNode;
  updates: ReactNode;
  account: ReactNode;
  devices: ReactNode;
}) {
  const sections = buildAvatarSettingsDestinations("desktop", {
    appearance: <AppearanceSettings />,
    voice,
    providers: providers ?? undefined,
    models,
    runtimes,
    character: character ?? undefined,
    devices,
    account,
    developerApi: developerApi ?? undefined,
    updates,
  });
  return <main className="min-h-0 min-w-0 flex-1 overflow-hidden" aria-label="Settings">
    <SettingsLayout
      sections={sections}
      onClose={onClose}
      initialSection={resolveAvatarSettingsSectionAlias(initialSection)}
    />
  </main>;
}
