import type { AvatarReplyLength, ProfileBackgroundPolicy } from "@assistant/core/conversation";

/**
 * Platform-neutral contract for the shared Profiles settings panel. The panel
 * owns presentation only: hosts supply data and perform every command, so the
 * same component serves iOS and desktop.
 */

/**
 * One agent on the account. Every device stores every agent, so a row is
 * available even when its preferred computer is offline. `id` is the agent id:
 * its template id and the id of its main thread.
 */
export interface ProfileSummary {
  id: string;
  displayName: string;
  description?: string;
  /** The preferred computer; empty when any computer may run it. */
  hostId: string;
  /** Human name of the preferred computer, or "Any computer". */
  hostName: string;
  /** The built-in Conversation profile configures the main chat and cannot be deleted. */
  protected: boolean;
  /** Works behind the conversation on one desktop, only while everything is idle. */
  background?: boolean;
  provider?: string;
  /** Name of the model config this profile runs. */
  configName?: string;
  selectedModel?: string;
  /** Models this computer offers for the agent. Empty/undefined means no model selection here. */
  availableModels?: readonly string[];
}

export interface ProfileModelSelection { connectionId: string; model: string }
export interface ProfileModelConnection { id: string; name: string; models: readonly string[]; allowsExactModel?: boolean }

/** The editable fields of one agent. */
export interface ProfileDetail {
  connections?: readonly ProfileModelConnection[];
  displayName: string;
  description: string;
  instructions: string;
  /** Opaque revision the store requires back on every write. */
  revision: string;
  /** Computers that may run this profile. Empty means any computer. */
  spawnDeviceIds?: readonly string[];
  /** Shared model config. Empty means Default. */
  modelConfigId?: string;
  showThinking?: boolean;
  avatarReplyLength?: AvatarReplyLength;
  /** GPU memory cap for this profile's local model in GB. Null uses the computer's limit. */
  maxVramGb?: number | null;
  /** Present for a background profile: when and where it may run. */
  background?: ProfileBackgroundPolicy;
  /** Shown above the fields. */
  note?: string;
  /** Explains the model choice; replaces the default note when there are no connections. */
  modelNote?: string;
}

/** Only the fields the user actually changed. */
export interface ProfileChanges {
  spawnDeviceIds?: string[];
  displayName?: string;
  description?: string;
  instructions?: string;
  modelConfigId?: string;
  showThinking?: boolean;
  avatarReplyLength?: AvatarReplyLength;
  maxVramGb?: number | null;
  /** A background profile's policy. Its owner is also its only spawn device. */
  background?: ProfileBackgroundPolicy;
}

export interface ProfileHost {
  id: string;
  name: string;
  online: boolean;
}

export interface ProfileTemplate {
  id: string;
  label: string;
  description?: string;
}

export interface CreateProfileInput {
  /** Computers that may run the new agent. Empty means any computer. */
  hostIds: string[];
  displayName: string;
  template: string;
  /** Shared model config. Defaults to `default` when omitted by an older caller. */
  configId?: string;
}

export const DEFAULT_PROFILE_TEMPLATES: readonly ProfileTemplate[] = [
  { id: "general", label: "General", description: "An all-purpose assistant" },
  { id: "research", label: "Research", description: "Reads sources and reports back" },
  { id: "coding", label: "Coding", description: "Works in code and terminals" },
  { id: "vision", label: "Vision", description: "Analyzes images and screenshots" },
];

/**
 * Throw this from `saveProfile`/`deleteProfile` when the agent changed since it
 * was read. The panel reloads it and tells the user.
 */
export class ProfileConflictError extends Error {
  constructor(message = "This profile was changed on another device.") {
    super(message);
    this.name = "ProfileConflictError";
  }
}

export interface ProfilesPanelProps {
  profiles: readonly ProfileSummary[];
  /** Computers offered as places an agent may run. */
  hosts: readonly ProfileHost[];
  /** Shared model configs the profile can run. */
  configs?: readonly { id: string; name: string }[];
  /** False refuses a computer for the selected config. Omitted computers stay selectable. */
  maySpawn?(deviceId: string, configId: string): boolean;
  /** Roster state: `loading` before the first list arrives, `error` when it failed. */
  status?: "loading" | "ready" | "error";
  error?: string;
  onRefresh?(): void;
  templates?: readonly ProfileTemplate[];
  loadProfile(profile: ProfileSummary): Promise<ProfileDetail>;
  saveProfile(profile: ProfileSummary, changes: ProfileChanges, expectedRevision: string): Promise<ProfileDetail>;
  deleteProfile(profile: ProfileSummary, expectedRevision: string): Promise<void>;
  createProfile(input: CreateProfileInput): Promise<void>;
}
