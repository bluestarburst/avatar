import { useCallback, useEffect, useState } from "react";
import { Button, CheckboxField, Field, Input, Notice, SettingsFooter, SettingsRow, SettingsSection, ToggleField } from "../design/index.js";
import {
  t3Agent, configureDeveloperApi, getDeveloperApiStatus, issueDeveloperApiKey, revokeDeveloperApiKey, stopDeveloperApiSharing,
  type DeveloperApiSettings as ApiSettings, type DeveloperApiStatus,
} from "../tauriBridge.js";

const DEFAULT_PORT = 18434;
const messageOf = (error: unknown) => error instanceof Error ? error.message : typeof error === "string" ? error : "The Developer API request failed.";
const when = (seconds: number) => new Date(seconds * 1000).toLocaleString();

/**
 * Host settings for the optional external API. The native gateway owns listener,
 * grants and key verifiers; this component keeps only drafts and a one-time key
 * secret. Assistant and Avatar clients never use this path, so toggling it does
 * not affect normal host/client chat.
 */
type Host = { deviceId: string; displayName: string };

export function DeveloperApiSettings({ hosts }: { hosts?: readonly Host[] }) {
  return <><T3Agents />{hosts && <InferenceHost hosts={hosts} />}<ExternalApi /></>;
}

function InferenceHost({ hosts }: { hosts: readonly Host[] }) {
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const select = useCallback(async (deviceId?: string) => {
    setBusy(true);
    setError("");
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      setSelected(await invoke<string | null>("assistant_desktop_inference_client", { deviceId }));
    } catch (e) { setError(messageOf(e)); }
    finally { setBusy(false); }
  }, []);
  useEffect(() => { void select(); }, [select]);
  return <SettingsSection title="OpenCode model host" description="New Avatar OpenCode sessions use models shared by this computer over OpenRTC. Leave all switches off to use the local model.">
    {hosts.map(host => <ToggleField key={host.deviceId} label={host.displayName} disabled={busy}
      selected={selected === host.deviceId} onChange={on => void select(on ? host.deviceId : "")}
      description="Send prompts and tool results to this enrolled computer." />)}
    {selected && !hosts.some(host => host.deviceId === selected)
      ? <ToggleField label="Selected host is offline" disabled={busy} selected onChange={() => void select("")} description="Turn off to return to the local model." />
      : !hosts.length && <p>Enable enrolled inference hosting and share a model on another computer.</p>}
    {error && <p role="alert">{error}</p>}
  </SettingsSection>;
}

function T3Agents() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [connected, setConnected] = useState<Record<string, boolean>>({});
  useEffect(() => {
    let active = true;
    for (const agent of ["hermes", "opencode", "pi"]) {
      void t3Agent(agent).then(value => {
        if (active) setConnected(old => ({ ...old, [agent]: value }));
      }).catch(error => { if (active) setMessage(messageOf(error)); });
    }
    return () => { active = false; };
  }, []);
  return (
    <SettingsSection title="T3 Code" description="Use Avatar’s agents and tools independently of HTTP grants. OpenCode can use a shared model. Pi uses Avatar’s local model. Avatar installs the required runtimes automatically.">
      {["Hermes", "OpenCode", "Pi"].map(name => {
        const agent = name.toLowerCase();
        return <ToggleField key={agent} label={`Connect ${name} to T3 Code`} selected={connected[agent] ?? false} disabled={busy || !(agent in connected)}
          description={`Set up Avatar · ${name} for new T3 Code sessions. Disconnecting removes the provider.`}
          onChange={enabled => {
            setMessage("");
            setBusy(true);
            void t3Agent(agent, enabled).then(value => setConnected(old => ({ ...old, [agent]: value })))
              .catch(error => setMessage(messageOf(error))).finally(() => setBusy(false));
          }} />;
      })}
      {message && <p role="alert">{message}</p>}
    </SettingsSection>
  );
}

function ExternalApi() {
  const [status, setStatus] = useState<DeveloperApiStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [port, setPort] = useState(String(DEFAULT_PORT));
  const [publicUrl, setPublicUrl] = useState("");
  const [origins, setOrigins] = useState("");
  const [keyName, setKeyName] = useState("");
  const [keyModels, setKeyModels] = useState<string[]>([]);
  const [perMinute, setPerMinute] = useState("60");
  const [concurrent, setConcurrent] = useState("1");
  const [days, setDays] = useState("30");
  const [secret, setSecret] = useState<{ name: string; value: string } | null>(null);

  const adopt = useCallback((next: DeveloperApiStatus | null) => {
    setStatus(next);
    const settings = next?.snapshot?.settings;
    if (settings) {
      setPort(String(settings.port || DEFAULT_PORT));
      setPublicUrl(settings.publicUrl ?? "");
      setOrigins(settings.allowedOrigins.join(", "));
    }
  }, []);
  useEffect(() => {
    let active = true;
    void Promise.resolve(getDeveloperApiStatus()).then(next => { if (active) adopt(next); })
      .catch(error => { if (active) setMessage(messageOf(error)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [adopt]);

  async function run(action: () => Promise<DeveloperApiStatus | null> | null, done?: string) {
    setBusy(true); setMessage("");
    try {
      const next = await action();
      if (next) { adopt(next); if (done) setMessage(done); }
    } catch (error) {
      setMessage(messageOf(error));
      try { adopt(await getDeveloperApiStatus()); } catch { /* keep the last known status */ }
    } finally { setBusy(false); }
  }

  if (loading) return <SettingsSection title="External API"><SettingsRow title="Status" status="Loading…" /></SettingsSection>;
  if (!status) return <SettingsSection title="External API"><SettingsRow title="Status" status={message || "The Developer API is available only in the desktop app."} /></SettingsSection>;
  const snapshot = status.snapshot;
  if (!status.available || !snapshot) return <SettingsSection title="External API"><SettingsRow title="Status" status={<span role="alert" className="text-destructive-foreground">{status.unavailableReason ?? "The Developer API is unavailable on this host."}</span>} /></SettingsSection>;

  const settings = snapshot.settings;
  const save = (patch: Partial<ApiSettings>, done?: string) => run(() => configureDeveloperApi({ ...settings, ...patch }), done);
  const listening = snapshot.listeningUrl;
  const base = settings.publicUrl ?? listening;
  const shared = settings.models;
  const toggleModel = (model: string, on: boolean) => void save({ models: on ? [...new Set([...settings.models, model])] : settings.models.filter(m => m !== model) });
  const toggleKeyModel = (model: string, on: boolean) => setKeyModels(on ? [...new Set([...keyModels, model])] : keyModels.filter(m => m !== model));
  const activeKeys = snapshot.keys.filter(key => !key.revoked);

  async function issue() {
    setBusy(true); setMessage("");
    try {
      const result = await issueDeveloperApiKey({
        name: keyName.trim(), models: keyModels.filter(m => shared.includes(m)), agents: [],
        requestsPerMinute: Number(perMinute), maxConcurrent: Number(concurrent),
        expiresAt: Math.floor(Date.now() / 1000) + Math.round(Number(days) * 86400), allowApprovals: false,
      });
      if (result) { setSecret({ name: result.key.name, value: result.secret }); setKeyName(""); setKeyModels([]); }
      adopt(await getDeveloperApiStatus());
    } catch (error) { setMessage(messageOf(error)); }
    finally { setBusy(false); }
  }
  async function copy(text: string) {
    try { await navigator.clipboard.writeText(text); setMessage("Copied."); } catch { setMessage("Copy is unavailable here; select the text manually."); }
  }

  const code = "rounded-sm bg-secondary px-1 py-px font-mono text-xs text-foreground [overflow-wrap:anywhere]";
  return <>
    <SettingsSection title="External API"
      description="Let other LLM tools call this computer's shared models with an API key. Avatar clients keep using their normal secure connection and never need this.">
      <ToggleField label="Enable external API" selected={settings.enabled} disabled={busy}
        description="Off by default. Binds a local port and requires an API key for every request."
        onChange={enabled => void save({ enabled, port: enabled ? Number(port) || 0 : settings.port }, enabled ? undefined : "External API stopped.")} />
      <dl className="grid gap-2 text-sm sm:grid-cols-[8rem_minmax(0,1fr)]" aria-live="polite">
        <dt className="font-medium">Listener</dt><dd className="text-muted-foreground">{listening ? <code className={code}>{listening}</code> : settings.enabled ? "Not listening" : "Stopped"}</dd>
        <dt className="font-medium">Reachability</dt><dd className="text-muted-foreground">{settings.publicUrl ? <>Your forwarded URL <code className={code}>{settings.publicUrl}</code> — unverified until a client outside this computer connects.</> : "This computer only. Use enrolled inference hosting for other Avatar devices."}</dd>
      </dl>
      {status.listenError ? <div><Notice variant="error">{status.listenError}</Notice></div> : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Local port" description="0 chooses one automatically.">
          <Input inputMode="numeric" value={port} onChange={event => setPort(event.target.value)} disabled={busy} aria-label="Local port" /></Field>
        <Field label="Forwarded HTTPS URL" description="Optional.">
          <Input value={publicUrl} onChange={event => setPublicUrl(event.target.value)} disabled={busy} placeholder="https://api.example.com" aria-label="Forwarded HTTPS URL" /></Field>
        <Field label="Allowed browser origins" description="Comma separated, optional." className="sm:col-span-2">
          <Input value={origins} onChange={event => setOrigins(event.target.value)} disabled={busy} placeholder="https://app.example.com" aria-label="Allowed browser origins" /></Field>
      </div>
      <SettingsFooter status="API keys are required even when the URL is public. Requests and replies pass through whatever forwarding or HTTPS service you choose; this is not end-to-end encrypted from the calling tool to this computer.">
        {listening ? <Button variant="ghost" disabled={busy} onClick={() => void run(() => stopDeveloperApiSharing(), "Sharing stopped.")}>Stop sharing</Button> : null}
        <Button variant="outline" disabled={busy}
          onClick={() => void save({
            port: Number(port) || 0, publicUrl: publicUrl.trim() || null,
            allowedOrigins: origins.split(",").map(origin => origin.trim()).filter(Boolean),
          }, "Developer API settings saved.")}>Save connection settings</Button>
      </SettingsFooter>
    </SettingsSection>

    <SettingsSection title="Shared models" description="Raw model inference only. Callers can send their own tool definitions, but nothing is run on this computer.">
      {status.availableModels.length === 0
        ? <SettingsRow title="No models" description="Start an Avatar llama.cpp model or install an Ollama model first." />
        : <ul className="grid gap-0.5">{status.availableModels.map(model => <li key={model}>
            <CheckboxField label={<span className="font-mono text-xs">{model}</span>} checked={shared.includes(model)} disabled={busy} onChange={event => toggleModel(model, event.target.checked)} /></li>)}</ul>}
      <SettingsFooter status="Un-sharing a model immediately ends its active API streams and revokes every key's access to it." />
    </SettingsSection>

    <SettingsSection title="Shared agents" description="Hermes agents are separate from raw models and need their own grant.">
      <SettingsRow title={status.availableAgents.length === 0 ? "No agents" : "Available agents"}
        description={status.availableAgents.length === 0 ? "No Hermes profile on this host has a qualified API endpoint yet, so agent sharing is not offered." : status.availableAgents.join(", ")} />
    </SettingsSection>

    <SettingsSection title="Client keys" description="One key per tool or person. A key is shown once, when created.">
      {secret ? <div role="status"><Notice variant="success" title={`Key for ${secret.name}`} action={<>
        <Button variant="ghost" size="sm" onClick={() => { setSecret(null); setMessage(""); }}>I saved it</Button>
        <Button variant="outline" size="sm" onClick={() => void copy(secret.value)}>Copy key</Button>
      </>}>
        <code className={`block ${code}`} data-testid="developer-api-secret">{secret.value}</code>
        <span className="mt-1 block">Copy it now. It cannot be shown again.</span>
      </Notice></div> : null}
      <div className="grid gap-3">
        <Field label="Name"><Input value={keyName} onChange={event => setKeyName(event.target.value)} disabled={busy} aria-label="Key name" /></Field>
        <fieldset className="grid gap-0.5"><legend className="mb-1 text-sm font-medium">Models this key may use</legend>
          {shared.length === 0 ? <p className="text-xs text-muted-foreground">Share a model first.</p>
            : shared.map(model => <CheckboxField key={model} label={<span className="font-mono text-xs">{model}</span>} checked={keyModels.includes(model)} disabled={busy} onChange={event => toggleKeyModel(model, event.target.checked)} />)}</fieldset>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Requests per minute"><Input inputMode="numeric" value={perMinute} onChange={event => setPerMinute(event.target.value)} disabled={busy} aria-label="Requests per minute" /></Field>
          <Field label="Simultaneous requests"><Input inputMode="numeric" value={concurrent} onChange={event => setConcurrent(event.target.value)} disabled={busy} aria-label="Simultaneous requests" /></Field>
          <Field label="Expires in days" description="Up to 365."><Input inputMode="numeric" value={days} onChange={event => setDays(event.target.value)} disabled={busy} aria-label="Expires in days" /></Field>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-3">
          {settings.enabled ? null : <p className="mr-auto text-xs text-muted-foreground">Enable the external API to create keys.</p>}
          <Button disabled={busy || !keyName.trim() || keyModels.length === 0 || !settings.enabled} onClick={() => void issue()}>Create key</Button>
        </div>
      </div>
      {activeKeys.length === 0 ? <p className="text-sm text-muted-foreground">No active keys.</p> : <ul data-flush className="grid">{activeKeys.map(key => <li key={key.id} className="flex flex-wrap items-center gap-3 px-4 py-3 [&+&]:border-t [&+&]:border-border">
        <div className="grid min-w-0 flex-1 gap-0.5"><p className="text-sm font-medium [overflow-wrap:anywhere]">{key.name}</p>
          <p className="text-xs text-muted-foreground">{key.models.join(", ") || "No models"} · {key.requestsPerMinute}/min · expires {when(key.expiresAt)} · {snapshot.lastUsed[key.id] ? `last used ${when(snapshot.lastUsed[key.id])}` : "never used"}</p></div>
        <Button variant="destructive-outline" size="sm" aria-label={`Revoke ${key.name}`} disabled={busy} onClick={() => void run(() => revokeDeveloperApiKey(key.id), `${key.name} was revoked.`)}>Revoke</Button></li>)}</ul>}
    </SettingsSection>

    {base ? <SettingsSection title="Connect a tool" description="Use these values in any OpenAI- or Anthropic-compatible client.">
      <dl className="grid gap-2 text-sm sm:grid-cols-[12rem_minmax(0,1fr)]">
        <dt className="font-medium">OpenAI-compatible base URL</dt><dd><code className={code}>{base}/inference/v1</code></dd>
        <dt className="font-medium">Anthropic base URL</dt><dd><code className={code}>{base}/inference</code></dd>
        <dt className="font-medium">API key</dt><dd className="text-muted-foreground">Your client key, sent as a Bearer token (OpenAI) or <code className={code}>x-api-key</code> (Anthropic).</dd>
      </dl>
      <pre className="overflow-x-auto rounded-lg border border-border bg-secondary p-3 font-mono text-xs leading-5">{`curl ${base}/inference/v1/chat/completions \\\n  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \\\n  -d '{"model":"${shared[0] ?? "MODEL"}","messages":[{"role":"user","content":"Hello"}]}'`}</pre>
      {listening && !settings.publicUrl ? <SettingsFooter status="This address works on this computer. To reach it from another device, forward this port and enter that HTTPS URL above." /> : null}
    </SettingsSection> : null}

    <SettingsSection title="Activity" description="Counters reset when the app restarts. No prompts or replies are recorded.">
      <SettingsRow title="Requests" status={<span aria-live="polite" className="text-foreground">{snapshot.activeRequests} active · {snapshot.acceptedRequests} accepted · {snapshot.rejectedRequests} rejected</span>} />
    </SettingsSection>
    {message ? <p role="status" className="px-1 text-xs text-muted-foreground">{message}</p> : null}
  </>;
}
