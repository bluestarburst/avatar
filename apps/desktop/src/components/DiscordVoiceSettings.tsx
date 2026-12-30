import { useEffect, useState } from "react";
import { Button, Disclosure, SettingsRow, Spinner } from "../design/index.js";
import type { HermesDiscordGateway } from "@assistant/adapters/browser";

type Voice = NonNullable<HermesDiscordGateway["voice"]>;
type Status = Awaited<ReturnType<Voice["status"]>>;

/** Configuration and readiness only; Hermes' Discord commands own calls. */
export function DiscordVoiceSettings({ gateway, disabled }: { gateway: HermesDiscordGateway; disabled: boolean }) {
  const [status, setStatus] = useState<Status>();
  const [phase, setPhase] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    setStatus(undefined); setError("");
    void gateway.voice?.status().then(value => { if (active) setStatus(value); }, () => {
      if (active) setError("Discord voice status is unavailable on this host. Your Discord text settings are unchanged.");
    });
    return () => { active = false; };
  }, [gateway]);
  if (!gateway.voice) return null;
  async function check() {
    if (busy) return;
    setBusy(true); setError(""); setPhase("Checking local speech…");
    try { setStatus(await gateway.voice!.status()); }
    catch { setError("Discord voice status could not be refreshed. Check the host connection and try again."); }
    finally { setBusy(false); }
  }
  async function prepare() {
    if (busy || disabled) return;
    setBusy(true); setError(""); setNotice(""); setPhase("Preparing local Parakeet… The first download is about 480 MB.");
    try {
      const result = await gateway.voice!.prepare({ onProgress: step => setPhase(step === "restarting" ? "Restarting Hermes messaging…" : step === "connecting" ? "Connecting to Discord…" : "Preparing local Parakeet… The first download is about 480 MB.") });
      setStatus(result.voice);
      if (result.gateway.outcome === "connected") setNotice("Local speech is ready. Join a Discord voice channel, then use /voice join in a server text channel.");
      else setError(result.gateway.message);
    } catch {
      setError("Voice preparation could not be confirmed. Check Voice settings and the dependencies below, then retry. A call was not started.");
      try { setStatus(await gateway.voice!.status()); } catch { /* Retain confirmed status. */ }
    } finally { setBusy(false); }
  }
  return <SettingsRow title="Discord voice" aria-busy={busy}
    description="Talk in a server voice channel or send voice messages. Your speech is turned into text on this computer."
    status={<span role="status" className="flex items-center gap-1.5 text-foreground">{busy || !status && !error ? <><Spinner className="size-3.5" />{busy ? phase : "Checking local speech…"}</> : status?.prepared ? "Ready" : "Not set up yet"}</span>}>
    <div className="flex min-w-0 flex-wrap gap-2">
      <Button variant="secondary" size="sm" disabled={busy} onClick={() => void check()}>Check voice setup</Button>
      <Button variant="secondary" size="sm" disabled={disabled || busy || !status || Boolean(status.issues.length)} onClick={() => void prepare()}>Prepare Discord voice</Button>
    </div>
    {status?.issues.length ? <ul className="list-disc pl-5 text-xs text-muted-foreground">{status.issues.map(issue => <li key={issue}>{issue}</li>)}</ul> : null}
    <Disclosure title="How to start a call" panelClassName="text-sm text-muted-foreground">
      <ol className="grid list-decimal gap-2 pl-5">
        <li>Give the bot the Connect, Speak and Use Voice Activity permissions.</li>
        <li>Join a server voice channel, then send <code>/voice join</code> in a server text channel. Avatar listens to the people you allowed and posts the transcript there.</li>
        <li>Use <code>/voice leave</code> to end the call and <code>/voice status</code> to check it.</li>
      </ol>
      <p className="mt-3">In DMs, <code>/voice on</code> speaks replies to your voice messages, <code>/voice tts</code> speaks every reply, and <code>/voice off</code> stops. Private one-to-one calls aren’t supported.</p>
    </Disclosure>
    {error ? <p role="alert" className="text-xs text-destructive-foreground">{error}</p> : null}
    {notice ? <p role="status" className="text-xs text-muted-foreground">{notice}</p> : null}
  </SettingsRow>;
}
