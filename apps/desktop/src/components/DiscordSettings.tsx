import { useEffect, useRef, useState } from "react";
import { Button, Disclosure, Field, Input, SettingsFooter, SettingsRow, SettingsSection, Spinner, ToggleField } from "../design/index.js";
import type { HermesDiscordGateway, HermesDiscordStatus } from "@assistant/adapters/browser";
import { DiscordVoiceSettings } from "./DiscordVoiceSettings.js";

export function DiscordSettings({ gateway }: { gateway?: HermesDiscordGateway }) {
  const [status, setStatus] = useState<HermesDiscordStatus>();
  const [editing, setEditing] = useState(false);
  const [token, setToken] = useState("");
  const [users, setUsers] = useState("");
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState("Saving Discord settings…");
  const [error, setError] = useState("");
  const [refreshError, setRefreshError] = useState("");
  const [notice, setNotice] = useState("");
  const pending = useRef(false);
  const generation = useRef(0);
  const operation = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    ++generation.current;
    setStatus(undefined); setToken(""); setUsers(""); setError(""); setRefreshError(""); setNotice(""); setEditing(false); setBusy(false);
    pending.current = false;
    if (!gateway) return;
    let active = true;
    let reading = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      if (!active || reading) return;
      clearTimeout(timer);
      if (pending.current || document.visibilityState === "hidden") { timer = setTimeout(refresh, 3000); return; }
      const version = generation.current;
      reading = true;
      try {
        const value = await gateway!.status();
        if (active && version === generation.current && !pending.current) {
          setStatus(value);
          setRefreshError("");
          if (value.connected) { setNotice(""); setError(""); }
          else if (value.error) setNotice("");
        }
      } catch {
        if (active && version === generation.current && !pending.current) setRefreshError("Discord status could not be refreshed. Your saved settings were kept.");
      } finally { reading = false; if (active) timer = setTimeout(refresh, 3000); }
    }
    void refresh();
    const focused = () => { void refresh(); };
    window.addEventListener("focus", focused);
    document.addEventListener("visibilitychange", focused);
    return () => {
      active = false; ++generation.current; clearTimeout(timer); operation.current?.abort();
      window.removeEventListener("focus", focused); document.removeEventListener("visibilitychange", focused);
    };
  }, [gateway]);

  async function save(enabled: boolean | undefined, credentials = false) {
    if (!gateway || pending.current) return;
    const version = ++generation.current;
    const controller = new AbortController(); operation.current = controller;
    pending.current = true; setBusy(true); setError(""); setNotice("");
    setPhase(enabled === undefined ? "Restarting Hermes messaging gateway…" : "Saving Discord settings…");
    try {
      const observation = { signal: controller.signal, onProgress: (step: "saving" | "restarting" | "connecting") => {
        if (version === generation.current) setPhase(step === "saving" ? "Saving Discord settings…" : step === "restarting" ? "Restarting Hermes messaging gateway…" : "Connecting to Discord…");
      } };
      const result = enabled === undefined ? await gateway.restart(observation) : await gateway.configure({ enabled, ...(credentials ? {
        ...(token.trim() ? { botToken: token.trim() } : {}),
        allowedUserIds: users.split(",").map(id => id.trim()).filter(Boolean),
      } : {}) }, observation);
      if (version === generation.current) {
        setToken(""); setStatus(result.status); setEditing(false);
        if (result.outcome === "failed") setError(result.message);
        else setNotice(result.message);
      }
    } catch (reason) {
      if (version !== generation.current) return;
      setToken("");
      setError(reason instanceof Error ? reason.message : "Discord settings could not be applied.");
      // Reconcile once after ambiguous mutations; never replay them.
      try { const value = await gateway.status(); if (version === generation.current) setStatus(value); } catch { /* Keep last confirmed view. */ }
    } finally { if (version === generation.current) { pending.current = false; setBusy(false); } }
  }

  async function check() {
    if (!gateway || pending.current) return;
    const version = ++generation.current;
    pending.current = true; setBusy(true); setPhase("Checking Discord connection…"); setError(""); setNotice("");
    try {
      const result = await gateway.check();
      if (version === generation.current) { setStatus(result.status); setNotice(result.message); }
    } catch { if (version === generation.current) setError("Discord connection could not be checked. Your saved settings were kept."); }
    finally { if (version === generation.current) { pending.current = false; setBusy(false); } }
  }

  const label = !status?.enabled ? "Off" : status.connected ? "Connected to Discord" : status.error || ["fatal", "startup_failed", "error"].includes(status.state) ? "Discord needs attention" : status.state === "gateway_stopped" ? "Messaging gateway stopped" : "Connecting to Discord…";
  return <SettingsSection title="Discord" description="Talk to your assistant through Discord DMs and server mentions." aria-busy={busy}>
      {!status ? gateway && !error && !refreshError ? <div role="status" aria-label="Loading Discord settings" className="flex items-center justify-between gap-6 motion-safe:animate-pulse">
        <div className="grid flex-1 gap-1.5"><div className="h-4 w-40 rounded-sm bg-secondary" /><div className="h-3 w-64 rounded-sm bg-secondary" /></div>
        <div className="h-[18px] w-[30px] rounded-full bg-secondary" />
        <span className="sr-only">Loading Discord settings…</span>
      </div> : <SettingsRow title="Discord" status={<span role="status">{gateway ? "Discord settings are unavailable." : "Discord settings will be available when the local Hermes host is ready."}</span>} /> : !status.supported ? <SettingsRow title="Discord" status={<span role="status">This Hermes version does not expose Discord settings.</span>} /> : <>
        <ToggleField label="Discord communication" selected={status.enabled} disabled={busy}
          description="Uses Hermes on this host. The host must stay running. Changes restart its messaging gateway when needed."
          onChange={enabled => {
            if (enabled && (!status.botTokenSet || !status.allowedUserIds.length)) { setEditing(true); setError(""); setNotice(""); }
            else void save(enabled);
          }} />
        <SettingsRow title="Connection"
          description={<>Discord conversations use General’s model and tools. Allowed users can ask the assistant to act on this host. Want help? Ask Avatar: <q>Please set up Discord messaging</q>. Choose a bot name and server in chat; Avatar can guide the browser steps. Sign in and paste the secret token privately when asked.</>}
          status={<span role="status" aria-atomic="true" className="flex items-center gap-1.5 text-foreground">{busy ? <><Spinner className="size-3.5" />{phase}</> : label}</span>}
          control={<>
            <Button variant="ghost" disabled={busy} onClick={() => void check()}>Check connection</Button>
            {status.enabled ? <Button variant="outline" disabled={busy} onClick={() => void save(undefined)}>Restart messaging gateway</Button> : null}
            <Button variant="outline" disabled={busy} onClick={() => { setEditing(!editing); setToken(""); setUsers(status.allowedUserIds.join(", ")); }}>{editing ? "Close setup" : "Set up Discord"}</Button>
          </>} />
        {editing ? <form className="grid min-w-0 gap-3 bg-secondary/50" aria-label="Discord setup" onSubmit={event => { event.preventDefault(); void save(true, true); }}>
          <Disclosure title="Step-by-step Discord setup" panelClassName="text-sm text-muted-foreground">
            <ol aria-label="Discord setup steps" className="grid list-decimal gap-4 pl-5 leading-relaxed break-words">
              <li><strong className="text-foreground">Choose your bot.</strong> Open the <a className="underline" href="https://discord.com/developers/applications" target="_blank" rel="noreferrer">Discord Developer Portal</a> and sign in. Reuse your existing application, or select New Application and give it a name, such as Avatar. New applications include a bot.</li>
              <li><strong className="text-foreground">Allow messages.</strong> Open Bot → Privileged Gateway Intents. Enable Message Content Intent, then save. This lets Hermes read messages. Numeric user IDs need no Server Members Intent; enable that only if the gateway requests it to resolve usernames or roles.</li>
              <li><strong className="text-foreground">Add it to your server.</strong> Open Installation. Enable Guild Install and choose Discord Provided Link. Under Guild Install, add the bot and applications.commands scopes. Give it View Channels, Send Messages and Read Message History; Administrator is unnecessary. Open the install link, choose Add to server, select your server and authorize. You need Manage Server permission. Review any channel-specific restrictions too.</li>
              <li><strong className="text-foreground">Allow your account.</strong> In Discord, open User Settings → Advanced → Developer Mode. Right-click your own profile (long-press on mobile), copy your user ID and paste it below. Only add people you trust to act on this host.</li>
              <li><strong className="text-foreground">Connect this host.</strong> On the portal’s Bot page, generate a token if needed and paste it directly into Bot token below. Never paste your token into chat. Resetting a token invalidates the old one; keep an existing saved token unless replacing it deliberately. Select Save and enable Discord and wait for Connected to Discord. Keep this host running and use each bot on only one host.</li>
              <li><strong className="text-foreground">Try a conversation.</strong> Open the bot’s profile in your shared server and send it a DM, or mention it in an allowed channel. Confirm a reply arrives. A server invite and your DM privacy settings can affect delivery. The optional /sethome command selects a Discord destination for cross-platform messages; it is not required for replies. Scheduled messages from the main chat still default to that chat.</li>
            </ol>
            <p className="mt-4">If connection fails, check the saved error: invalid token → replace it privately; privileged intent error → enable the requested intent; forbidden delivery → check shared server, DM privacy and channel permissions. After correcting it, use Check connection or Restart messaging gateway.</p>
          </Disclosure>
          <Field label="Bot token" description="Stored by Hermes on this host. Never synced to your other devices.">
            <Input type="password" autoComplete="new-password" value={token} maxLength={4096} disabled={busy} placeholder={status.botTokenSet ? "Token saved · leave blank to keep it" : "Paste your Discord bot token"} onChange={event => setToken(event.target.value)} />
          </Field>
          <Field label="Allowed Discord user IDs" description="Use comma-separated IDs. In Discord, enable Developer Mode, then copy your user ID.">
            <Input value={users} maxLength={2048} disabled={busy} placeholder="Your numeric user ID" onChange={event => setUsers(event.target.value)} />
          </Field>
          <div className="flex justify-end"><Button type="submit" disabled={busy || (!status.botTokenSet && !token.trim()) || !users.trim()}>{busy ? "Saving…" : "Save and enable Discord"}</Button></div>
        </form> : null}
        {!busy && status.error && status.error !== error ? <p role="alert" className="whitespace-pre-line text-xs text-destructive-foreground [overflow-wrap:anywhere]">{status.error}</p> : null}
        {status.enabled && gateway ? <DiscordVoiceSettings gateway={gateway} disabled={busy || !status.connected} /> : null}
      </>}
      {error || refreshError || notice || (!status && gateway && !busy) ? <SettingsFooter status={<>
        {error ? <span role="alert" className="block whitespace-pre-line text-destructive-foreground">{error}</span> : null}
        {refreshError ? <span role="alert" className="block text-destructive-foreground">{refreshError}</span> : null}
        {notice ? <span role="status" className="block">{notice}</span> : null}
      </>}>
        {!status && gateway && !busy ? <Button variant="ghost" onClick={() => void check()}>Check connection</Button> : null}
      </SettingsFooter> : null}
  </SettingsSection>;
}
