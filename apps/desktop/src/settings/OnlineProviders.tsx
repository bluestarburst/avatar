import { Copy, ExternalLink } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { HarnessAdapter, HermesConnection, HermesModelsCommand, HermesModelsResult } from "@assistant/adapters/browser";
import type { NativeReplicationStore } from "@assistant/core/conversation";
import { Button, Disclosure, Field, Input, Notice, SelectControl, SettingsGroup, SettingsRow, StatusText } from "../design/index.js";
import { connectionBadgeVariant, connectionStatusLabel, primaryProviderRecovery, providerRecoveryMessage } from "../providerRecovery.js";
import { onlineModelUse, setOnlineModelUse, type OnlineUse } from "./builtinModelConfigs.js";
import { ProviderCard, ProviderGrid, useProviderPages } from "./ProviderPages.js";
import { forgetRoutes } from "./routeState.js";
import type { SharedProviderKeys } from "./sharedCloudProviders.js";

/** Plain descriptions and where to get a key, in display order. A service missing here still gets a card. */
const SERVICES: Record<string, { label: string; description: string; keyUrl?: string }> = {
  "openai-codex": { label: "ChatGPT", description: "Use your ChatGPT plan by signing in" },
  anthropic: { label: "Anthropic", description: "Claude models, paid by use", keyUrl: "https://platform.claude.com/settings/keys" },
  "openai-api": { label: "OpenAI", description: "GPT models, paid by use", keyUrl: "https://platform.openai.com/api-keys" },
  gemini: { label: "Gemini", description: "Google's models, with a free allowance", keyUrl: "https://aistudio.google.com/apikey" },
  openrouter: { label: "OpenRouter", description: "Models from many companies with one key", keyUrl: "https://openrouter.ai/settings/keys" },
  xai: { label: "xAI", description: "Grok models, paid by use", keyUrl: "https://console.x.ai" },
  deepseek: { label: "DeepSeek", description: "Low-cost DeepSeek models", keyUrl: "https://platform.deepseek.com/api_keys" },
  nous: { label: "Nous", description: "Nous Research's service; sign in to use it" },
  nvidia: { label: "NVIDIA", description: "Open models hosted by NVIDIA", keyUrl: "https://build.nvidia.com/settings/api-keys" },
  cloudflare: { label: "Cloudflare", description: "Open models on your Cloudflare account", keyUrl: "https://dash.cloudflare.com/profile/api-tokens" },
};
/** What people call the service, for a sentence. */
export const serviceLabel = (id: string) => SERVICES[id]?.label ?? "An online service";
const ORDER = Object.keys(SERVICES);
const rank = (id: string) => (ORDER.indexOf(id) + 1) || ORDER.length + 1;

const USES = [
  { id: "off", label: "Don't use it in chats" },
  { id: "backup", label: "Only when this computer can't" },
  { id: "first", label: "Always use it first" },
];

type Store = Pick<NativeReplicationStore, "modelConfigs" | "putModelConfig">;

/**
 * Online services Hermes can reach: one card each, with its settings behind it.
 * An API key saved here is sealed to every signed-in device when `sharedKeys`
 * is given; a sign-in stays on this computer because Hermes does not return
 * the token.
 */
export function OnlineProviders({ manageModels, sharedKeys, replica, replicaChanged, useWhenConnected = false, onSaved }: {
  manageModels: NonNullable<HarnessAdapter["manageModels"]>;
  sharedKeys?: SharedProviderKeys;
  /** With it, a provider's page also chooses how chats use the service. */
  replica?: Store;
  replicaChanged?(): Promise<void>;
  /** First-run setup: chats use the service as soon as it is connected. */
  useWhenConnected?: boolean;
  onSaved?(): void;
}) {
  const { setOpen } = useProviderPages();
  const [status, setStatus] = useState<HermesModelsResult>();
  const [oauth, setOauth] = useState<{ connectionId: string; sessionId: string; verificationUrl: string; userCode: string }>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  /** The last result, shown on the page it belongs to. */
  const [message, setMessage] = useState<{ id?: string; text: string; error?: boolean }>();
  const applyStatus = useCallback((result: HermesModelsResult) => {
    setStatus(result);
    if (result.pendingOAuth?.[0]) setOauth(result.pendingOAuth[0]);
  }, []);
  const command = useCallback(async (value: HermesModelsCommand) => {
    const result = await manageModels(value);
    if (result.status !== "ok") throw new Error(result.reason ?? (result.status === "busy"
      ? "Avatar is working. Try again when it is done." : "Avatar could not finish that. Try again."));
    return result;
  }, [manageModels]);
  useEffect(() => {
    let active = true;
    void manageModels({ operation: "status" }).then(result => {
      if (!active) return;
      applyStatus(result);
      if (result.status !== "ok") setMessage({ text: result.reason ?? "Online services are not available on this computer.", error: true });
    }).catch(failure => { if (active) setMessage({ text: failure instanceof Error ? failure.message : String(failure), error: true }); });
    return () => { active = false; };
  }, [manageModels, applyStatus]);
  /** Reads the new state after a connection. Chats with no model to run on start using the service at once. */
  const connectedNow = useRef(async (_id: string) => undefined as void);
  connectedNow.current = async id => {
    const next = await command({ operation: "status" });
    const model = next.connections?.find(item => item.id === id)?.models[0];
    if (replica && model) {
      const chats = (await replica.modelConfigs()).find(row => row.configId === "default");
      if (useWhenConnected || (chats?.kind === "model_config_put" && !chats.entries.length)) {
        await setOnlineModelUse(replica, id, "first", model);
        forgetRoutes();
        await replicaChanged?.();
      }
    }
    applyStatus(next);
    onSaved?.();
  };
  useEffect(() => {
    if (!oauth) return;
    let active = true;
    const id = oauth.connectionId;
    const timer = setInterval(() => {
      void manageModels({ operation: "oauth_poll", connectionId: id, sessionId: oauth.sessionId }).then(result => {
        if (!active || result.oauthStatus === "pending") return;
        setOauth(undefined);
        if (result.oauthStatus !== "approved") return setMessage({ id, text: result.reason ?? "Sign-in did not finish. Try again.", error: true });
        setMessage({ id, text: "Signed in." });
        void connectedNow.current(id).catch(failure => setMessage({ id, text: failure instanceof Error ? failure.message : String(failure), error: true }));
      }).catch(() => { if (active) { setOauth(undefined); setMessage({ id, text: "Sign-in stopped. Start it again.", error: true }); } });
    }, 3000);
    return () => { active = false; clearInterval(timer); };
  }, [oauth, manageModels, applyStatus]);

  async function run(id: string, action: () => Promise<string | void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setMessage(undefined);
    try {
      const text = await action();
      if (text) setMessage({ id, text });
    } catch (failure) {
      setMessage({ id, text: failure instanceof Error ? failure.message : String(failure), error: true });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  const signIn = (id: string) => void run(id, async () => {
    const result = await command({ operation: "oauth_start", connectionId: id });
    if (result.sessionId && result.verificationUrl && result.userCode) {
      setOauth({ connectionId: id, sessionId: result.sessionId, verificationUrl: result.verificationUrl, userCode: result.userCode });
    }
  });

  const services = (status?.connections ?? []).filter(item => item.authentication !== "local")
    .sort((left, right) => rank(left.id) - rank(right.id));
  const recovery = status && primaryProviderRecovery(status);
  const broken = recovery && services.some(item => item.id === recovery.connectionId) ? recovery : undefined;
  const connected = (item: HermesConnection) => item.configured || item.health === "signed_in";
  return <ProviderGrid title="Online services" loading={status || message ? 0 : ORDER.length}
    description="Stronger models. Your messages go to the service, and most charge for use."
    status={<>
      {broken ? <Notice variant="error" title={providerRecoveryMessage(broken)}
        action={<Button size="sm" onClick={() => setOpen(broken.connectionId)}>Fix it</Button>} /> : null}
      {message && !message.id ? <StatusText role={message.error ? "alert" : "status"} tone={message.error ? "error" : undefined}>{message.text}</StatusText> : null}
    </>}>
    {services.map(item => {
      const service = SERVICES[item.id];
      const own = message?.id === item.id ? message : undefined;
      const signing = oauth?.connectionId === item.id ? oauth : undefined;
      return <ProviderCard key={item.id} id={item.id} provider={item.provider} kind="cloud" name={item.name} label={service?.label}
        description={service?.description ?? "Connected through Hermes"}
        badge={signing ? { label: "Waiting for sign-in", variant: "info" }
          : connected(item) ? { label: "Connected", variant: "success" }
            : item.health === "expired" ? { label: connectionStatusLabel(item), variant: connectionBadgeVariant(item) } : undefined}>
        <ServicePage item={item} keyUrl={service?.keyUrl} connected={connected(item)} busy={busy} shared={Boolean(sharedKeys)}
          chatUse={connected(item) && replica && item.models.length
            ? <ChatUse item={item} replica={replica} replicaChanged={replicaChanged} onSaved={onSaved} /> : null}
          signIn={signing ? <SignInCode code={signing.userCode} url={signing.verificationUrl} busy={busy} onCancel={() => void run(item.id, async () => {
            await command({ operation: "oauth_cancel", connectionId: item.id, sessionId: signing.sessionId });
            setOauth(undefined);
            return "Sign-in cancelled.";
          })} /> : null}
          message={busy ? <StatusText role="status">Working…</StatusText>
            : own ? <StatusText role={own.error ? "alert" : "status"} tone={own.error ? "error" : "success"}>{own.text}</StatusText> : null}
          onSignIn={() => signIn(item.id)}
          onConnect={secret => run(item.id, async () => {
            if (sharedKeys) await sharedKeys.save(item.id, item.name, secret);
            else await command({ operation: "connect", connectionId: item.id, ...secret });
            await connectedNow.current(item.id);
            return sharedKeys ? "Connected on every signed-in device." : "Connected.";
          })}
          onDisconnect={() => void run(item.id, async () => {
            if (sharedKeys && item.authentication === "api_key") await sharedKeys.remove(item.id);
            else await command({ operation: "disconnect", connectionId: item.id });
            if (replica && (await onlineModelUse(replica, item.id)).use !== "off") {
              await setOnlineModelUse(replica, item.id, "off");
              forgetRoutes();
              await replicaChanged?.();
            }
            applyStatus(await command({ operation: "status" }));
            onSaved?.();
            return sharedKeys && item.authentication === "api_key" ? "Disconnected on every device." : "Disconnected.";
          })}
          onTest={model => void run(item.id, async () => {
            await command({ operation: "validate", purpose: "conversation", model: { version: 1, provider: item.provider, connectionId: item.id, model } });
            return `It works: ${model} answered.`;
          })}
          onRefresh={() => void run(item.id, async () => { applyStatus(await command({ operation: "refresh" })); return "Model list updated."; })} />
      </ProviderCard>;
    })}
  </ProviderGrid>;
}

type Secret = { apiKey: string; accountId?: string; gatewayId?: string; gatewayToken?: string };

function ServicePage({ item, keyUrl, connected, busy, shared, chatUse, signIn, message, onSignIn, onConnect, onDisconnect, onTest, onRefresh }: {
  item: HermesConnection;
  keyUrl?: string;
  connected: boolean;
  busy: boolean;
  /** The key goes to every signed-in device. */
  shared: boolean;
  chatUse: React.ReactNode;
  signIn: React.ReactNode;
  message: React.ReactNode;
  onSignIn(): void;
  onConnect(secret: Secret): Promise<void>;
  onDisconnect(): void;
  onTest(model: string): void;
  onRefresh(): void;
}) {
  const key = useRef<HTMLInputElement>(null);
  const account = useRef<HTMLInputElement>(null);
  const gateway = useRef<HTMLInputElement>(null);
  const gatewayToken = useRef<HTMLInputElement>(null);
  const [filter, setFilter] = useState("");
  const cloudflare = item.id === "cloudflare";
  const models = [...new Set(item.models)];
  const visible = models.filter(model => model.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()));
  const keyForm = <form className="grid gap-3" onSubmit={event => {
    event.preventDefault();
    void onConnect({
      apiKey: key.current?.value.trim() ?? "",
      ...(cloudflare ? {
        accountId: account.current?.value.trim() || undefined,
        gatewayId: gateway.current?.value.trim() || undefined,
        gatewayToken: gatewayToken.current?.value || undefined,
      } : {}),
    }).then(() => {
      if (key.current) key.current.value = "";
      if (gatewayToken.current) gatewayToken.current.value = "";
    });
  }}>
    {keyUrl ? <p className="text-sm">
      <a className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-2" href={keyUrl} target="_blank" rel="noreferrer">
        Get a key from {item.name}<ExternalLink className="size-3.5" aria-hidden="true" />
      </a>, then paste it here.
    </p> : null}
    <Field label="API key" description={shared ? "Encrypted for each of your signed-in devices, and not shown again." : "Kept on this computer, and not shown again."}>
      <Input ref={key} type="password" autoComplete="off" required disabled={busy} />
    </Field>
    {cloudflare ? <Field label="Cloudflare account ID"><Input ref={account} required disabled={busy} /></Field> : null}
    <div className="flex justify-end"><Button type="submit" disabled={busy}>{connected ? "Change key" : "Connect"}</Button></div>
  </form>;
  const apiKey = item.authentication === "api_key";
  return <>
    <SettingsGroup>
      {item.health === "expired" && item.reason ? <Notice variant="error" title={item.reason} /> : null}
      {signIn}
      {connected ? <>
        {chatUse}
        <SettingsRow title="Connection" description={item.authentication === "native" ? "Set up in Hermes. Remove it there." : undefined}
          control={<>
            {models[0] ? <Button size="sm" variant="outline" disabled={busy} onClick={() => onTest(models[0]!)}>Check it works</Button> : null}
            {item.authentication === "native" ? null : <Button size="sm" variant="ghost" disabled={busy} onClick={onDisconnect}>Disconnect</Button>}
          </>} />
      </> : apiKey ? keyForm : signIn ? null : <SettingsRow title="Sign in"
        description={`Opens ${item.name} in your browser. You get a short code to enter there.`}
        control={<Button disabled={busy} onClick={onSignIn}>Sign in to {item.name}</Button>} />}
      {message}
    </SettingsGroup>
    <Disclosure title="Advanced">
      <SettingsGroup role="group" aria-label={`${item.name} advanced settings`}>
        {cloudflare ? <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Gateway ID (optional)"><Input ref={gateway} disabled={busy} /></Field>
          <Field label="Gateway token (optional)"><Input ref={gatewayToken} type="password" autoComplete="off" disabled={busy} /></Field>
          <StatusText className="sm:col-span-2">For Cloudflare AI Gateway. Saved together with the key.</StatusText>
        </div> : null}
        {connected && apiKey ? keyForm : null}
        <div className="grid gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-medium">Models{models.length ? ` (${models.length})` : ""}</h3>
            <Button size="sm" variant="outline" disabled={busy} onClick={onRefresh}>Refresh models</Button>
          </div>
          {models.length > 8 ? <Input type="search" aria-label="Filter models" placeholder="Filter models"
            value={filter} onChange={event => setFilter(event.target.value)} /> : null}
          {visible.length ? <ul className="max-h-80 divide-y divide-border overflow-y-auto" aria-label={`${item.name} models`}>
            {visible.map(model => <li key={model} className="py-2 text-sm [overflow-wrap:anywhere]">{model}</li>)}
          </ul> : <StatusText>{models.length ? "No matching models." : "The list appears after you connect."}</StatusText>}
        </div>
      </SettingsGroup>
    </Disclosure>
  </>;
}

/** Whether and when the shared Default list sends chats to this service. */
function ChatUse({ item, replica, replicaChanged, onSaved }: {
  item: HermesConnection;
  replica: Store;
  replicaChanged?(): Promise<void>;
  onSaved?(): void;
}) {
  const [use, setUse] = useState<OnlineUse>();
  const [model, setModel] = useState(item.models[0]!);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void onlineModelUse(replica, item.id).then(found => {
      if (!active) return;
      setUse(found.use);
      if (found.model) setModel(found.model);
    }).catch(failure => { if (active) setError(String(failure)); });
    return () => { active = false; };
  }, [replica, item.id]);
  async function save(nextUse: OnlineUse, nextModel: string) {
    const before = { use, model };
    setUse(nextUse);
    setModel(nextModel);
    setError("");
    try {
      await setOnlineModelUse(replica, item.id, nextUse, nextModel);
      forgetRoutes();
      await replicaChanged?.();
      onSaved?.();
    } catch (failure) {
      setUse(before.use);
      setModel(before.model);
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }
  return <>
    <SettingsRow title="Use in chats" description="Applies to your main chats on every signed-in device. Background work stays on this computer."
      control={<SelectControl label="Use in chats" value={use ?? "off"} disabled={!use} options={USES} onChange={value => void save(value as OnlineUse, model)} />} />
    {use && use !== "off" ? <SettingsRow title="Model" control={<SelectControl label="Model" value={model}
      options={[...new Set([model, ...item.models])].map(id => ({ id, label: id }))} onChange={value => void save(use, value)} />} /> : null}
    {error ? <StatusText role="alert" tone="error">{error}</StatusText> : null}
  </>;
}

function SignInCode({ code, url, busy, onCancel }: { code: string; url: string; busy: boolean; onCancel(): void }) {
  const [copied, setCopied] = useState("");
  return <div role="status"><Notice title="Finish signing in" action={<div className="flex flex-wrap gap-2">
    <Button variant="outline" size="sm" onClick={() => void navigator.clipboard.writeText(code)
      .then(() => setCopied("Code copied."), () => setCopied("Select the code and copy it yourself."))}><Copy aria-hidden="true" />Copy code</Button>
    <Button variant="ghost" size="sm" disabled={busy} onClick={onCancel}>Cancel</Button>
  </div>}>
    <span className="block">1. Copy this code: <code className="font-mono text-foreground">{code}</code></span>
    <span className="block">2. <a className="font-medium text-foreground underline underline-offset-2" href={url} target="_blank" rel="noreferrer">Open the sign-in page</a> and enter it.</span>
    {copied ? <span className="block text-xs">{copied}</span> : null}
  </Notice></div>;
}
