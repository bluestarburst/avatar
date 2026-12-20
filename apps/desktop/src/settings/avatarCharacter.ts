import type { HermesModelsResult } from "@assistant/adapters/browser";
import { DEFAULT_AGENT_ID, type NativeReplicationStore, type ProfileTemplate } from "@assistant/core/conversation";

/**
 * Avatar's character has one home: the instructions of its saved (replicated)
 * profile. Materialization writes them into Hermes' SOUL.md and nothing reads
 * SOUL.md back, so the mode switch and Character settings write here.
 */
export type AvatarCharacters = NonNullable<HermesModelsResult["avatarCharacters"]>;
export type AvatarCharacter = AvatarCharacters["avatar"];
type Templates = Pick<NativeReplicationStore, "profileTemplates" | "putProfileTemplate">;

export async function avatarTemplate(store: Templates): Promise<ProfileTemplate> {
  const row = (await store.profileTemplates()).find(item => item.kind === "profile_template_put" && item.template.templateId === DEFAULT_AGENT_ID);
  if (row?.kind !== "profile_template_put") throw new Error("The saved Avatar profile is not ready yet.");
  return row.template;
}

export async function writeAvatarCharacter(store: Templates, instructions: string): Promise<void> {
  await store.putProfileTemplate({ ...await avatarTemplate(store), instructions });
}

const builtin = (instructions: string, characters: AvatarCharacters) =>
  [characters.assistant, characters.avatar].find(character => character.instructions === instructions);

/** Text the person wrote carries its name as a "# name" heading; the app's own characters are saved exactly. */
export function parseCharacter(instructions: string, characters: AvatarCharacters): AvatarCharacter {
  // A profile with nothing saved yet runs the app's character for this computer's Avatar mode.
  if (!instructions) return characters[characters.mode];
  const heading = /^# ([^\n]+)\n\n/.exec(instructions);
  if (heading) return { name: heading[1]!, instructions: instructions.slice(heading[0].length) };
  return { name: (builtin(instructions, characters) ?? characters[characters.mode]).name, instructions };
}

export function formatCharacter(character: AvatarCharacter, characters: AvatarCharacters): string {
  const name = character.name.trim();
  // Hermes reads SOUL.md with universal newlines; save the same text it reports.
  const instructions = character.instructions.replace(/\r\n?/g, "\n");
  const text = builtin(instructions, characters)?.name === name ? instructions : `# ${name}\n\n${instructions}`;
  if (new TextEncoder().encode(text).length > 60 * 1024) throw new Error("Use character instructions under 60 KiB.");
  return text;
}

/** The mode switch chooses between the app's characters. Text the person wrote is kept: returns false. */
export async function followAvatarMode(store: Templates, characters: AvatarCharacters, enabled: boolean): Promise<boolean> {
  const { instructions } = await avatarTemplate(store);
  if (instructions && !builtin(instructions, characters)) return false;
  await writeAvatarCharacter(store, characters[enabled ? "avatar" : "assistant"].instructions);
  return true;
}
