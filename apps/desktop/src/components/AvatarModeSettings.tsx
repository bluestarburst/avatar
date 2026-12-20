import { useEffect, useState } from "react";
import { emitTo } from "@tauri-apps/api/event";
import { Button, SettingsSection, StatusText, ToggleField } from "../design/index.js";
import { getAvatarMode, setAvatarMode, type AvatarModeStatus } from "../tauriBridge.js";

const messageOf = (error: unknown) => error instanceof Error ? error.message : typeof error === "string" ? error : "Avatar mode could not change.";

/**
 * The overlay follows this computer's native preference. The character is account-wide:
 * `applyCharacter` writes it into the saved Avatar profile, and returns false when it kept the person's own text.
 */
export function AvatarModeSettings({ applyCharacter, onChanged }: { applyCharacter(enabled: boolean): Promise<boolean>; onChanged?(): void }) {
  const [status, setStatus] = useState<AvatarModeStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => {
    let active = true;
    void Promise.resolve(getAvatarMode()).then(value => { if (active) setStatus(value); }).catch(error => { if (active) setMessage(messageOf(error)); });
    return () => { active = false; };
  }, []);
  if (!status) return null;
  async function change(enabled: boolean) {
    setBusy(true); setMessage("");
    try {
      const next = await setAvatarMode(enabled);
      if (!next) return;
      setStatus(next);
      try {
        setMessage(!await applyCharacter(enabled)
          ? "Your custom character was kept. Avatar mode changed only the overlay."
          : enabled ? "Avatar mode is on. Your next reply uses the avatar personality." : "Avatar mode is off. Your next reply uses the default assistant personality.");
      } catch (error) {
        setMessage(`Avatar mode changed, but the character did not: ${messageOf(error)}`);
      }
      onChanged?.();
    } catch (error) { setMessage(messageOf(error)); }
    finally { setBusy(false); }
  }
  return <SettingsSection title="Avatar mode">
    <ToggleField label="Enable Avatar mode" selected={status.enabled} disabled={busy} onChange={enabled => void change(enabled)}
      description={status.overlaySupported
        ? "Show the desktop avatar on this computer and use the avatar personality on all your computers. Off uses the default assistant personality."
        : "Use the avatar personality on all your computers. The desktop avatar overlay isn't available on this platform yet."} />
    {status.enabled && status.overlaySupported && <Button variant="outline" disabled={busy}
      onClick={() => void emitTo("avatar", "avatar-replay-reactions").catch(error => setMessage(messageOf(error)))}>
      Replay recent reactions
    </Button>}
    {message ? <div><StatusText role="status">{message}</StatusText></div> : null}
  </SettingsSection>;
}
