import type { ReactNode } from "react";
import {
  Brain,
  CircleUserRound,
  Code2,
  Cpu,
  LayoutGrid,
  MessagesSquare,
  MonitorSmartphone,
  Palette,
  PersonStanding,
  RefreshCw,
  ShieldCheck,
  UserRound,
  Volume2,
  type LucideIcon,
} from "lucide-react";
import type { SettingsDestination } from "./SettingsLayout.js";

/** Which Avatar surface may show a settings section. */
export type AvatarSettingsPlatform = "desktop" | "mobile" | "web";

/**
 * Canonical settings IA for Avatar. Desktop and mobile/web assemble content
 * into these ids; host-only sections are filtered out on controllers.
 */
export type AvatarSettingsSectionId =
  | "appearance"
  | "voice"
  | "providers"
  | "models"
  | "runtimes"
  | "character"
  | "permissions"
  | "communications"
  | "devices"
  | "account"
  | "developerApi"
  | "updates";

export type AvatarSettingsSectionMeta = {
  id: AvatarSettingsSectionId;
  title: string;
  group: string;
  icon: LucideIcon;
  platforms: readonly AvatarSettingsPlatform[];
};

export const AVATAR_SETTINGS_CATALOG: readonly AvatarSettingsSectionMeta[] = [
  {
    id: "appearance",
    title: "Appearance",
    group: "Preferences",
    icon: Palette,
    platforms: ["desktop", "mobile", "web"],
  },
  {
    id: "voice",
    title: "Voice",
    group: "Preferences",
    icon: Volume2,
    platforms: ["desktop", "mobile", "web"],
  },
  {
    id: "providers",
    title: "AI providers",
    group: "Avatar",
    icon: LayoutGrid,
    platforms: ["desktop"],
  },
  {
    id: "models",
    title: "Models",
    group: "Avatar",
    icon: Brain,
    platforms: ["desktop", "mobile", "web"],
  },
  {
    id: "runtimes",
    title: "Computer",
    group: "Avatar",
    icon: Cpu,
    platforms: ["desktop"],
  },
  {
    id: "character",
    title: "Character",
    group: "Avatar",
    icon: PersonStanding,
    platforms: ["desktop"],
  },
  {
    id: "permissions",
    title: "Permissions",
    group: "Avatar",
    icon: ShieldCheck,
    platforms: ["desktop"],
  },
  {
    id: "communications",
    title: "Communications",
    group: "Avatar",
    icon: MessagesSquare,
    platforms: ["desktop"],
  },
  {
    id: "devices",
    title: "Devices",
    group: "Account",
    icon: MonitorSmartphone,
    platforms: ["desktop", "mobile", "web"],
  },
  {
    id: "account",
    title: "Account",
    group: "Account",
    icon: CircleUserRound,
    platforms: ["desktop", "mobile", "web"],
  },
  {
    id: "developerApi",
    title: "Developer",
    group: "Support",
    icon: Code2,
    platforms: ["desktop"],
  },
  {
    id: "updates",
    title: "Updates",
    group: "Support",
    icon: RefreshCw,
    platforms: ["desktop", "mobile", "web"],
  },
];

/** Section metadata visible on one platform, in display order. */
export function avatarSettingsSections(platform: AvatarSettingsPlatform): AvatarSettingsSectionMeta[] {
  return AVATAR_SETTINGS_CATALOG.filter(section => section.platforms.includes(platform));
}

export function avatarSettingsSectionIds(platform: AvatarSettingsPlatform): AvatarSettingsSectionId[] {
  return avatarSettingsSections(platform).map(section => section.id);
}

/**
 * Build SettingsLayout destinations from the shared catalog.
 * Sections without content are omitted (optional host-only slots).
 */
export function buildAvatarSettingsDestinations(
  platform: AvatarSettingsPlatform,
  content: Partial<Record<AvatarSettingsSectionId, ReactNode>>,
  options?: {
    titleOverrides?: Partial<Record<AvatarSettingsSectionId, string>>;
    /** Prefer UserRound on mobile account rows when desired. */
    iconOverrides?: Partial<Record<AvatarSettingsSectionId, LucideIcon>>;
  },
): SettingsDestination[] {
  return avatarSettingsSections(platform).flatMap(section => {
    const body = content[section.id];
    if (body == null) return [];
    return [{
      id: section.id,
      title: options?.titleOverrides?.[section.id] ?? section.title,
      group: section.group,
      icon: options?.iconOverrides?.[section.id] ?? (platform !== "desktop" && section.id === "account" ? UserRound : section.icon),
      content: body,
    }];
  });
}

/** Deep-link aliases used by desktop/mobile open-settings callers. */
export function resolveAvatarSettingsSectionAlias(initialSection: string | undefined): string | undefined {
  if (!initialSection) return undefined;
  if (initialSection === "profiles" || initialSection === "configs") return "models";
  if (initialSection === "engines" || initialSection === "cloud") return "providers";
  if (initialSection === "installations" || initialSection === "computer") return "runtimes";
  if (initialSection === "developer" || initialSection === "api") return "developerApi";
  if (initialSection === "overlay" || initialSection === "personality") return "character";
  if (initialSection === "approvals" || initialSection === "workspace") return "permissions";
  if (initialSection === "discord") return "communications";
  return initialSection;
}
