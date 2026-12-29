import { useCallback, useEffect, useState } from "react";
import { Button, CheckboxField, Disclosure, Field, Input, Notice, SettingsFooter, SettingsRow, SettingsSection, ToggleField } from "../design/index.js";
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
  return <SettingsSection title="Run OpenCode models on" description="Prompts and tool results go to the computer you choose. With none on, OpenCode uses this one.">
    {hosts.map(host => <ToggleField key={host.deviceId} label={host.displayName} disabled={busy}
      selected={selected === host.deviceId} onChange={on => void select(on ? host.deviceId : "")} />)}
    {selected && !hosts.some(host => host.deviceId === selected)
      ? <ToggleField label="Selected host is offline" disabled={busy} selected onChange={() => void select("")} description="Turn off to use this computer instead." />
      : !hosts.length && <p className="text-muted-foreground">Turn on “Share models with my devices” on another computer first.</p>}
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
    <SettingsSection title="Use in T3 Code" description="Avatar installs anything these need.">
      {["Hermes", "OpenCode", "Pi"].map(name => {
        const agent = name.toLowerCase();
        return <ToggleField key={agent} label={name} selected={connected[agent] ?? false} disabled={busy || !(agent in connected)}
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
  // Keys outlive the switch, so they stay reachable for revoking while it is off.
  const open = settings.enabled || Boolean(listening) || activeKeys.length > 0;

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
    <SettingsSection title="External API">
      <ToggleField label="Let other apps use my models" selected={settings.enabled} disabled={busy}
        description="Each app needs an API key."
        onChange={enabled => void save({ enabled, port: enabled ? Number(port) || 0 : settings.port }, enabled ? undefined : "External API stopped.")} />
      {settings.enabled || listening ? <SettingsRow title="Address" aria-live="polite"
        description={settings.publicUrl ? <><code className={code}>{settings.publicUrl}</code> (unverified until a client outside this computer connects)</> : undefined}
        control={listening ? <code className={code}>{listening}</code> : <span className="text-muted-foreground">Not running</span>} /> : null}
      {status.listenError ? <div><Notice variant="error">{status.listenError}</Notice></div> : null}
      {open ? <Disclosure title="Advanced"><div className="grid gap-3 sm:grid-cols-2">
        <Field label="Port" description="0 picks one for you.">
          <Input inputMode="numeric" value={port} onChange={event => setPort(event.target.value)} disabled={busy} aria-label="Local port" /></Field>
        <Field label="Public HTTPS address" description="Optional.">
          <Input value={publicUrl} onChange={event => setPublicUrl(event.target.value)} disabled={busy} placeholder="https://api.example.com" aria-label="Forwarded HTTPS URL" /></Field>
        <Field label="Allowed websites" description="Optional, separated by commas." className="sm:col-span-2">
          <Input value={origins} onChange={event => setOrigins(event.target.value)} disabled={busy} placeholder="https://app.example.com" aria-label="Allowed browser origins" /></Field>
      </div>
      <SettingsFooter status="Whichever service runs a public address can read the requests and replies. They are not end-to-end encrypted.">
        {listening ? <Button variant="ghost" disabled={busy} onClick={() => void run(() => stopDeveloperApiSharing(), "Sharing stopped.")}>Stop sharing</Button> : null}
        <Button variant="outline" disabled={busy}
          onClick={() => void save({
            port: Number(port) || 0, publicUrl: publicUrl.trim() || null,
            allowedOrigins: origins.split(",").map(origin => origin.trim()).filter(Boolean),
          }, "Saved.")}>Save</Button>
      </SettingsFooter></Disclosure> : null}
    </SettingsSection>
    {open ? <>

    <SettingsSection title="Shared models">
      {status.availableModels.length === 0
        ? <SettingsRow title="No models" description="Install one in Computer first." />
        : <ul className="grid gap-0.5">{status.availableModels.map(model => <li key={model}>
            <CheckboxField label={<span className="font-mono text-xs">{model}</span>} checked={shared.includes(model)} disabled={busy} onChange={event => toggleModel(model, event.target.checked)} /></li>)}</ul>}
      {shared.length ? <SettingsFooter status="Turning a model off stops apps that are using it right away." /> : null}
    </SettingsSection>

    {status.availableAgents.length ? <SettingsSection title="Available agents">
      <SettingsRow title={status.availableAgents.join(", ")} />
    </SettingsSection> : null}

    <SettingsSection title="API keys">
      {secret ? <div role="status"><Notice variant="success" title={`Key for ${secret.name}`} action={<>
        <Button variant="ghost" size="sm" onClick={() => { setSecret(null); setMessage(""); }}>I saved it</Button>
        <Button variant="outline" size="sm" onClick={() => void copy(secret.value)}>Copy key</Button>
      </>}>
        <code className={`block ${code}`} data-testid="developer-api-secret">{secret.value}</code>
        <span className="mt-1 block">Copy it now. You won’t see it again.</span>
      </Notice></div> : null}
      <div className="grid gap-3">
        <Field label="Name"><Input value={keyName} onChange={event => setKeyName(event.target.value)} disabled={busy} aria-label="Key name" /></Field>
        <fieldset className="grid gap-0.5"><legend className="mb-1 text-sm font-medium">Models</legend>
          {shared.length === 0 ? <p className="text-xs text-muted-foreground">Share a model first.</p>
            : shared.map(model => <CheckboxField key={model} label={<span className="font-mono text-xs">{model}</span>} checked={keyModels.includes(model)} disabled={busy} onChange={event => toggleKeyModel(model, event.target.checked)} />)}</fieldset>
        <Disclosure title="Limits"><div className="grid gap-3 sm:grid-cols-3">
          <Field label="Requests per minute"><Input inputMode="numeric" value={perMinute} onChange={event => setPerMinute(event.target.value)} disabled={busy} aria-label="Requests per minute" /></Field>
          <Field label="Simultaneous requests"><Input inputMode="numeric" value={concurrent} onChange={event => setConcurrent(event.target.value)} disabled={busy} aria-label="Simultaneous requests" /></Field>
          <Field label="Expires in days" description="Up to 365."><Input inputMode="numeric" value={days} onChange={event => setDays(event.target.value)} disabled={busy} aria-label="Expires in days" /></Field>
        </div></Disclosure>
        <div className="flex flex-wrap items-center justify-end gap-3">
          <Button disabled={busy || !keyName.trim() || keyModels.length === 0 || !settings.enabled} onClick={() => void issue()}>Create key</Button>
        </div>
      </div>
      {activeKeys.length === 0 ? null : <ul data-flush className="grid">{activeKeys.map(key => <li key={key.id} className="flex flex-wrap items-center gap-3 px-5 py-3">
        <div className="grid min-w-0 flex-1 gap-0.5"><p className="text-sm font-medium [overflow-wrap:anywhere]">{key.name}</p>
          <p className="text-xs text-muted-foreground">{key.models.join(", ") || "No models"} · {key.requestsPerMinute}/min · expires {when(key.expiresAt)} · {snapshot.lastUsed[key.id] ? `last used ${when(snapshot.lastUsed[key.id])}` : "never used"}</p></div>
        <Button variant="destructive-outline" size="sm" aria-label={`Revoke ${key.name}`} disabled={busy} onClick={() => void run(() => revokeDeveloperApiKey(key.id), `${key.name} was revoked.`)}>Revoke</Button></li>)}</ul>}
    </SettingsSection>

    {base ? <SettingsSection title="Connect an app">
      <dl className="grid gap-2 text-sm sm:grid-cols-[12rem_minmax(0,1fr)]">
        <dt className="font-medium">OpenAI base URL</dt><dd><code className={code}>{base}/inference/v1</code></dd>
        <dt className="font-medium">Anthropic base URL</dt><dd><code className={code}>{base}/inference</code></dd>
        <dt className="font-medium">API key</dt><dd className="text-muted-foreground">The key you created above</dd>
      </dl>
      <Disclosure title="Example"><pre className="overflow-x-auto rounded-lg bg-secondary p-3 font-mono text-xs leading-5">{`curl ${base}/inference/v1/chat/completions \\\n  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \\\n  -d '{"model":"${shared[0] ?? "MODEL"}","messages":[{"role":"user","content":"Hello"}]}'`}</pre></Disclosure>
      {listening && !settings.publicUrl ? <SettingsFooter status="Works on this computer only." /> : null}
    </SettingsSection> : null}

    <SettingsSection title="Activity">
      <SettingsRow title="Requests since launch" description="Prompts and replies are never recorded."
        control={<span aria-live="polite" className="text-muted-foreground">{snapshot.activeRequests} active · {snapshot.acceptedRequests} accepted · {snapshot.rejectedRequests} rejected</span>} />
    </SettingsSection>
    </> : null}
    {message ? <p role="status" className="px-1 text-xs text-muted-foreground">{message}</p> : null}
  </>;
}
