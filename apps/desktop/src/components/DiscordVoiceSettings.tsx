import { useEffect, useState } from "react";
import { Button, Disclosure, Spinner } from "../design/index.js";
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
    setBusy(true); setError(""); setNotice(""); setPhase("Preparing local Parakeet Ultra… The first download is about 465 MB.");
    try {
      const result = await gateway.voice!.prepare({ onProgress: step => setPhase(step === "restarting" ? "Restarting Hermes messaging…" : step === "connecting" ? "Connecting to Discord…" : "Preparing local Parakeet Ultra… The first download is about 465 MB.") });
      setStatus(result.voice);
      if (result.gateway.outcome === "connected") setNotice("Local speech is ready. Join a Discord voice channel, then use /voice join in a server text channel.");
      else setError(result.gateway.message);
    } catch {
      setError("Voice preparation could not be confirmed. Check Voice settings and the dependencies below, then retry. A call was not started.");
      try { setStatus(await gateway.voice!.status()); } catch { /* Retain confirmed status. */ }
    } finally { setBusy(false); }
  }
  return <div className="grid min-w-0 gap-3" aria-busy={busy}>
    <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
    <div className="grid min-w-0 gap-0.5">
    <h3 className="text-sm font-medium">Discord voice</h3>
    <p className="text-xs text-muted-foreground">Speak with the assistant in a server voice channel or send a voice message. Speech is transcribed locally with Parakeet Ultra. Replies use {status?.provider === "pocket" ? "Pocket TTS" : status?.provider === "omnivoice" ? "OmniVoice" : "the engine selected in Voice settings"}; change the engine and cloned voice in Voice settings.</p>
    <p role="status" className="flex items-center gap-1.5 text-xs text-foreground">{busy || !status && !error ? <><Spinner className="size-3.5" />{busy ? phase : "Checking local speech…"}</> : status?.prepared ? "Local speech prepared · call status is available with /voice status" : "Local speech needs preparation"}</p>
    </div>
    <div className="flex shrink-0 flex-wrap gap-2">
      <Button variant="ghost" disabled={busy} onClick={() => void check()}>Check voice setup</Button>
      <Button variant="outline" disabled={disabled || busy || !status || Boolean(status.issues.length)} onClick={() => void prepare()}>Prepare Discord voice</Button>
    </div>
    </div>
    {status?.issues.length ? <ul className="list-disc pl-5 text-xs text-muted-foreground">{status.issues.map(issue => <li key={issue}>{issue}</li>)}</ul> : null}
    <Disclosure title="How to start a call" panelClassName="text-sm text-muted-foreground">
      <ol className="grid list-decimal gap-2 pl-5">
        <li>Give the bot Connect, Speak and Use Voice Activity permissions in your server and voice channel.</li>
        <li>Join a server voice channel, then send <code>/voice join</code> in a server text channel. Hermes listens to allowed users and posts the transcript there.</li>
        <li>Use <code>/voice leave</code> to end the call and <code>/voice status</code> to check it. The host must stay running.</li>
      </ol>
      <p className="mt-3">For voice messages in DMs, use <code>/voice on</code> for spoken replies to voice input, <code>/voice tts</code> for all replies, or <code>/voice off</code>. These choices are saved by Hermes. Discord private one-to-one calls are not supported.</p>
    </Disclosure>
    {error ? <p role="alert" className="text-xs text-destructive-foreground">{error}</p> : null}
    {notice ? <p role="status" className="text-xs text-muted-foreground">{notice}</p> : null}
  </div>;
}
