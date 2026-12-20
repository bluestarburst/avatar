import { useEffect, useRef, useState } from "react";
import type { NativeReplicationStore } from "@assistant/core/conversation";
import { RotateCcw, Upload } from "lucide-react";
import { Button, Field, Input, SettingsFooter, SettingsSection, Textarea } from "../design/index.js";
import { avatarTemplate, formatCharacter, parseCharacter, writeAvatarCharacter, type AvatarCharacters } from "../settings/avatarCharacter.js";

/** Drafts only: the character is the saved Avatar profile's instructions. */
export function PersonalitySettings({ replica, characters, replicaChanged }: {
  replica: Pick<NativeReplicationStore, "profileTemplates" | "putProfileTemplate">;
  characters(): Promise<AvatarCharacters>;
  replicaChanged(): void | Promise<void>;
}) {
  const [snapshot, setSnapshot] = useState<{ saved: string; characters: AvatarCharacters }>();
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const imported = useRef<HTMLInputElement>(null);
  const alive = useRef(false);
  const pending = useRef(false);
  const read = async () => {
    const known = await characters();
    return { saved: (await avatarTemplate(replica)).instructions, characters: known };
  };
  const unavailable = (error: unknown) => error instanceof Error ? error.message : "Character settings are unavailable.";
  useEffect(() => {
    alive.current = true;
    void read().then(value => {
      if (!alive.current) return;
      const character = parseCharacter(value.saved, value.characters);
      setSnapshot(value); setName(character.name); setInstructions(character.instructions);
    }).catch(error => { if (alive.current) setMessage(unavailable(error)); });
    return () => { alive.current = false; };
  }, [replica]);
  async function save() {
    if (!snapshot || pending.current) return;
    pending.current = true; setBusy(true); setMessage("");
    try {
      if ((await avatarTemplate(replica)).instructions !== snapshot.saved) {
        throw new Error("Character settings changed. Reload before saving; your draft is kept.");
      }
      const saved = formatCharacter({ name, instructions }, snapshot.characters);
      await writeAvatarCharacter(replica, saved);
      await replicaChanged();
      if (!alive.current) return;
      setSnapshot({ ...snapshot, saved });
      setMessage("Saved. Your next reply uses this character; conversations, memories, and work are kept.");
    } catch (error) { if (alive.current) setMessage(error instanceof Error ? error.message : "Character settings could not be saved."); }
    finally { pending.current = false; if (alive.current) setBusy(false); }
  }
  async function importFile(file?: File) {
    if (!file) return;
    try {
      if (file.size > 60 * 1024) throw new Error("Choose a text or Markdown file under 60 KiB.");
      const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      if (alive.current) { setInstructions(text); setMessage("Imported. Review the instructions, then save."); }
    } catch (error) { if (alive.current) setMessage(error instanceof Error ? error.message : "The file could not be read as UTF-8 text."); }
    finally { if (imported.current) imported.current.value = ""; }
  }
  async function reload() {
    if (pending.current) return;
    pending.current = true; setBusy(true);
    try {
      const value = await read();
      if (!alive.current) return;
      // Refresh what a save compares against, keeping unsaved input for conflict recovery.
      if (!snapshot) { const character = parseCharacter(value.saved, value.characters); setName(character.name); setInstructions(character.instructions); }
      setSnapshot(value); setMessage(snapshot ? "Latest settings loaded. Your draft is kept; save to apply it." : "");
    } finally { pending.current = false; if (alive.current) setBusy(false); }
  }
  const defaults = snapshot?.characters[snapshot.characters.mode];
  function resetToDefault() {
    if (!defaults) { setMessage("Default character settings are unavailable."); return; }
    setName(defaults.name);
    setInstructions(defaults.instructions);
    setMessage(`Restored the ${defaults.name} default. Save to apply.`);
  }
  const defaultHint = defaults ? `Default for the current Avatar mode setting: ${defaults.name}.` : null;
  return <SettingsSection title="Character" description="Choose who your assistant is and how it speaks." aria-label="Personality"
    headerAction={<>
      <Button variant="ghost-muted" size="sm" disabled={busy || !defaults} onClick={resetToDefault}><RotateCcw aria-hidden="true" />Reset to default</Button>
      <Button variant="ghost-muted" size="sm" disabled={busy || !snapshot} onClick={() => imported.current?.click()}><Upload aria-hidden="true" />Import instructions</Button>
    </>}>
    <Field label="Name">
      <Input value={name} maxLength={128} disabled={busy || !snapshot} onChange={event => setName(event.target.value)} />
    </Field>
    <Field label="Character instructions" description={`Applies to your Avatar chat on all your computers. Tools and approvals stay managed by Hermes.${defaultHint ? ` ${defaultHint}` : ""}`}>
      <Textarea value={instructions} rows={10} disabled={busy || !snapshot} onChange={event => setInstructions(event.target.value)} />
    </Field>
    <input ref={imported} type="file" accept=".md,.txt,text/plain,text/markdown" className="hidden" aria-label="Import character instructions file" onChange={event => void importFile(event.target.files?.[0])} />
    <SettingsFooter status={message ? <span role="status">{message}</span> : null}>
      <Button variant="ghost" disabled={busy} onClick={() => void reload().catch(() => { if (alive.current) setMessage("Character settings could not be reloaded."); })}>Reload settings</Button>
      <Button disabled={busy || !snapshot || !name.trim() || !instructions.trim()} onClick={() => void save()}>{busy ? "Saving…" : "Save character"}</Button>
    </SettingsFooter>
  </SettingsSection>;
}
