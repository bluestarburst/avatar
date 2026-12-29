import { useEffect, useState, type ReactNode } from "react";
import { emitTo } from "@tauri-apps/api/event";
import { Button, SettingsRow, SettingsSection, StatusText, ToggleField } from "../design/index.js";
import { getAvatarMode, setAvatarMode, setMoveWindows, type AvatarModeStatus } from "../tauriBridge.js";

const messageOf = (error: unknown) => error instanceof Error ? error.message : typeof error === "string" ? error : "The desktop character could not change.";

/**
 * The overlay follows this computer's native preference. The character is account-wide:
 * `applyCharacter` writes it into the saved Avatar profile, and returns false when it kept the person's own text.
 * `children` are the overlay's own controls, shown only while it is on.
 */
export function AvatarModeSettings({ applyCharacter, onChanged, children, elsewhere, onBringHere }: {
  applyCharacter(enabled: boolean): Promise<boolean>; onChanged?(): void; children?: ReactNode;
  /** The other computer the character is on now, by name. */
  elsewhere?: string; onBringHere?(): void;
}) {
  const [status, setStatus] = useState<AvatarModeStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => {
    let active = true;
    void Promise.resolve(getAvatarMode()).then(value => { if (active) setStatus(value); }).catch(error => { if (active) setMessage(messageOf(error)); });
    // Hobbies are switched further down this page and reach the desktop a moment later.
    const timer = setInterval(() => void Promise.resolve(getAvatarMode()).then(value => { if (active && value) setStatus(prior => prior && { ...prior, hobbies: value.hobbies }); }).catch(() => undefined), 3000);
    return () => { active = false; clearInterval(timer); };
  }, []);
  if (!status) return null;
  async function changeWindows(on: boolean) {
    setBusy(true); setMessage("");
    try { setStatus(await setMoveWindows(on)); } catch (error) { setMessage(messageOf(error)); }
    finally { setBusy(false); }
  }
  async function change(enabled: boolean) {
    setBusy(true); setMessage("");
    try {
      const next = await setAvatarMode(enabled);
      if (!next) return;
      setStatus(next);
      try {
        setMessage(!await applyCharacter(enabled)
          ? "Your own character text was kept. Only the desktop character changed."
          : enabled ? "The character is on. Your next reply speaks as Avatar." : "The character is off. Your next reply uses the standard assistant.");
      } catch (error) {
        setMessage(`The desktop character changed, but how it speaks did not: ${messageOf(error)}`);
      }
      onChanged?.();
    } catch (error) { setMessage(messageOf(error)); }
    finally { setBusy(false); }
  }
  return <><SettingsSection title="Desktop character">
    <ToggleField label="Show a character on my desktop" selected={status.enabled} disabled={busy} onChange={enabled => void change(enabled)}
      description={status.overlaySupported
        ? "Optional. A 3D character sits on this computer's desktop and acts things out. Avatar also speaks in character on all your computers."
        : "Optional. Avatar speaks in character on all your computers. The desktop character isn't available on this platform yet."} />
    {status.enabled && status.overlaySupported ? <ToggleField label="Let Avatar move my windows"
      selected={status.moveWindows || status.hobbies} disabled={busy || status.hobbies} onChange={on => void changeWindows(on)}
      description={status.hobbies
        ? "On while Avatar has hobbies: it does as it likes on your desktop without asking."
        : "Avatar drags, carries and resizes windows when you ask, and now and then for fun. What it moves for fun it puts back. For fun, it leaves the window you are using alone."} /> : null}
    {status.enabled && status.overlaySupported && elsewhere && <div className="flex flex-wrap items-center justify-between gap-2">
      <StatusText>{`The character is on ${elsewhere} now. It follows you to the computer you use.`}</StatusText>
      <Button variant="outline" onClick={onBringHere}>Bring here</Button>
    </div>}
    {status.enabled && status.overlaySupported && !elsewhere && <SettingsRow title="Recent reactions" control={<Button variant="outline" disabled={busy}
      onClick={() => void emitTo("avatar", "avatar-replay-reactions").catch(error => setMessage(messageOf(error)))}>Replay</Button>} />}
    {message ? <div><StatusText role="status">{message}</StatusText></div> : null}
  </SettingsSection>{status.enabled && status.overlaySupported ? children : null}</>;
}
