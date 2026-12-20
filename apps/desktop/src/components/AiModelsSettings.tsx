import { Check, Copy, ExternalLink } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Tabs } from "@base-ui/react/tabs";
import { Badge, Button, Disclosure, Field, Input, Notice, SettingsFooter, SettingsRow, StatusText } from "../design/index.js";
import type { SharedProviderKeys } from "../settings/sharedCloudProviders.js";
import { EmbeddableSection } from "../settings/EmbeddableSection.js";
import { presentLocalModels } from "@assistant/ui";
import type { HarnessAdapter, HermesConnection, HermesModelsResult } from "@assistant/adapters/browser";
import { connectionBadgeVariant, connectionStatusLabel, primaryProviderRecovery, providerRecoveryMessage } from "../providerRecovery.js";

/**
 * Models Hermes can see on this computer. An API key saved here is sealed to
 * every signed-in device when `sharedKeys` is given; OAuth sign-in stays on
 * this computer because Hermes does not return the token.
 */
const LOCAL = "managed-local";
const providerTabClass = "shrink-0 rounded-md px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring data-[active]:bg-muted data-[active]:font-medium data-[active]:text-foreground";

export function AiModelsSettings({ harness, onSaved, embedded = false, refreshRevision = 0, enginesShownElsewhere = false, sharedKeys }: {
  harness: Pick<HarnessAdapter, "manageModels">;
  sharedKeys?: SharedProviderKeys;
  onSaved?(): void;
  /** Render as rows inside the single "This computer" section instead of its own card. */
  embedded?: boolean;
  refreshRevision?: number;
  /** Ollama and Hermes llama.cpp have their own engine cards beside this section. */
  enginesShownElsewhere?: boolean;
}) {
  const [connections, setConnections] = useState<HermesConnection[]>([]);
  const [capability, setCapability] = useState<HermesModelsResult["capability"]>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [message, setMessage] = useState("");
  const [connection, setConnection] = useState("");
  const [filter, setFilter] = useState("");
  const [oauth, setOauth] = useState<{ connectionId: string; sessionId: string; verificationUrl: string; userCode: string }>();
  const [copyFeedback, setCopyFeedback] = useState("");
  const [statusRecovery, setStatusRecovery] = useState<HermesModelsResult | undefined>();
  const providerChosen = useRef(false);
  const key = useRef<HTMLInputElement>(null);
  const account = useRef<HTMLInputElement>(null);
  const gateway = useRef<HTMLInputElement>(null);
  const gatewayToken = useRef<HTMLInputElement>(null);
  const applyStatus = (result: HermesModelsResult) => {
    if (!providerChosen.current && result.configuration?.assignments.conversation) {
      setConnection(result.configuration.assignments.conversation.connectionId);
      providerChosen.current = true;
    }
    if (result.pendingOAuth?.[0]) setOauth(result.pendingOAuth[0]);
    if (result.connections) setConnections(result.connections);
    if (result.capability) setCapability(result.capability);
    setStatusRecovery(result);
  };
  useEffect(() => {
    let active = true;
    providerChosen.current = false;
    setConnections([]); setCapability(undefined); setMessage(""); setStatusRecovery(undefined);
    if (!harness.manageModels) {
      setMessage("Model management is unavailable on this host.");
      return () => { active = false; };
    }
    void harness.manageModels?.({ operation: "status" }).then(result => {
      if (!active) return;
      applyStatus(result);
      if (result.status !== "ok") {
        setMessage(result.reason ?? "Model management is unsupported on this Hermes host.");
      } else {
        const recovery = primaryProviderRecovery(result);
        if (recovery) setMessage(providerRecoveryMessage(recovery));
      }
    }).catch(error => {
      if (active) setMessage(error instanceof Error ? error.message : "Hermes model management is unavailable.");
    });
    return () => { active = false; };
  }, [harness, refreshRevision]);
  useEffect(() => {
    if (!oauth) return;
    let active = true;
    const timer = setInterval(() => {
      void harness.manageModels?.({ operation: "oauth_poll", connectionId: oauth.connectionId, sessionId: oauth.sessionId }).then(result => {
        if (!active || result.oauthStatus === "pending") return;
        if (result.oauthStatus === "approved") { setMessage("Connected. You can select this provider in Profiles."); void harness.manageModels?.({ operation: "status" }).then(applyStatus); }
        else setMessage(result.reason ?? `Sign-in ${result.oauthStatus ?? "unavailable"}.`);
        setOauth(undefined);
      }).catch(() => { if (active) { setMessage("Sign-in owner is unavailable. Start sign-in again."); setOauth(undefined); } });
    }, 3000);
    return () => { active = false; clearInterval(timer); };
  }, [oauth, harness]);
  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true; setBusy(true); setMessage("");
    try { await action(); } catch (error) { setMessage(error instanceof Error ? error.message : "Model setup failed."); } finally { pending.current = false; setBusy(false); }
  }
  async function command(value: Parameters<NonNullable<HarnessAdapter["manageModels"]>>[0]) {
    const result = await harness.manageModels?.(value);
    if (!result || result.status !== "ok") throw new Error(result?.reason ?? (result?.status === "busy" ? "Wait until conversations and workers are idle." : "Hermes could not complete model setup."));
    return result;
  }
  const supported = capability?.management === true;
  // Every runtime on this computer (Ollama, Hermes llama.cpp, local endpoints) is "Local".
  const localConnections = connections.filter(item => item.authentication === "local");
  const engineCard = (item: HermesConnection) => enginesShownElsewhere
    && ["ollama", "llamacpp"].some(engine => item.id === engine || item.provider === engine);
  const otherLocalRuntimes = localConnections.filter(item => !engineCard(item) && item.models.length);
  const hasLocal = otherLocalRuntimes.length > 0;
  const providers = connections.filter(item => item.authentication !== "local");
  const selected = hasLocal && (connection === LOCAL || localConnections.some(item => item.id === connection))
    ? LOCAL : providers.find(item => item.id === connection)?.id ?? (hasLocal ? LOCAL : providers[0]?.id ?? "");
  const selectedConnection = providers.find(item => item.id === selected);
  const modelNames = [...new Set(selectedConnection?.models ?? [])];
  const visibleModels = modelNames.filter(model => model.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()));
  function chooseProvider(id: string) {
    providerChosen.current = true;
    setConnection(id);
    setFilter("");
    setMessage("");
    if (key.current) key.current.value = "";
    if (gatewayToken.current) gatewayToken.current.value = "";
  }
  // Recovery comes from Hermes status only — never from transient footer messages.
  const recovery = primaryProviderRecovery(statusRecovery ?? { connections });
  async function copyText(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopyFeedback(`${label} copied.`);
    } catch {
      setCopyFeedback("Copy is unavailable here; select the text manually.");
    }
  }
  function startOauth(connectionId: string) {
    void run(async () => {
      const result = await command({ operation: "oauth_start", connectionId });
      if (result.sessionId && result.verificationUrl && result.userCode) {
        setOauth({ connectionId, sessionId: result.sessionId, verificationUrl: result.verificationUrl, userCode: result.userCode });
        setConnection(connectionId);
        providerChosen.current = true;
      }
    });
  }
  return <EmbeddableSection embedded={embedded} title="Models" aria-label="Models">
    {recovery ? <Notice variant="error" title={providerRecoveryMessage(recovery)}
      action={recovery.health === "expired" || connections.find(item => item.id === recovery.connectionId)?.authentication === "oauth"
        ? <Button size="sm" disabled={busy || Boolean(oauth)} onClick={() => startOauth(recovery.connectionId)}>Sign in to {recovery.name}</Button>
        : undefined}>
      {recovery.nextAction === "Choose another model"
        ? "Choose a local model or another connected provider for the affected profile in Profiles. Existing chats keep their prior model until you send a new message."
        : "Sign in again, or choose another provider for the affected profile in Profiles without waiting for this provider to recover."}
    </Notice> : null}
    {selected ? <Tabs.Root value={selected} onValueChange={chooseProvider} data-flush>
      <Tabs.List aria-label="Model providers" className="flex min-w-0 gap-1 overflow-x-auto border-b border-border px-3 py-2">
        {hasLocal ? <Tabs.Tab value={LOCAL} className={providerTabClass}>Local</Tabs.Tab> : null}
        {providers.map(provider => <Tabs.Tab key={provider.id} value={provider.id} className={providerTabClass}>{provider.name}</Tabs.Tab>)}
      </Tabs.List>
      {hasLocal ? <Tabs.Panel value={LOCAL}
        className="min-w-0 divide-y divide-border [&>*]:px-4 [&>*]:py-3">
        {otherLocalRuntimes.map(runtime => <SettingsRow key={runtime.id} title={`Installed with ${runtime.name}`}>
          <ul className="max-h-80 divide-y divide-border overflow-y-auto" aria-label={`${runtime.name} models`}>
            {presentLocalModels(runtime.models).map(model => <li key={model.id} title={model.id}
              className="py-2 text-sm [overflow-wrap:anywhere]">{model.label}</li>)}
          </ul>
        </SettingsRow>)}
      </Tabs.Panel> : null}
      {selectedConnection ? <Tabs.Panel value={selected} className="grid min-w-0 gap-3 px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <Badge variant={connectionBadgeVariant(selectedConnection)}>
            {selectedConnection.configured || selectedConnection.health === "signed_in" ? <Check className="size-3" aria-hidden="true" /> : null}
            {oauth?.connectionId === selected ? "Waiting for sign-in" : connectionStatusLabel(selectedConnection)}
          </Badge>
          <div className="flex flex-wrap gap-2">
            {selectedConnection.configured ? <Button size="sm" variant="ghost"
              disabled={busy} onClick={() => void run(async () => {
                if (sharedKeys && selectedConnection.authentication === "api_key") {
                  await sharedKeys.remove(selected);
                  applyStatus(await command({ operation: "status" }));
                } else applyStatus(await command({ operation: "disconnect", connectionId: selected }));
                onSaved?.(); setMessage(sharedKeys && selectedConnection.authentication === "api_key" ? "Disconnected on every device." : "Disconnected.");
              })}>
              Disconnect
            </Button> : null}
            <Button size="sm" variant="outline" disabled={busy || !supported} onClick={() => void run(async () => {
              applyStatus(await command({ operation: "refresh" })); setMessage("Models refreshed.");
            })}>Refresh models</Button>
          </div>
        </div>
        {modelNames.length > 8 ? <Input type="search" aria-label="Filter models" placeholder="Filter models"
          value={filter} onChange={event => setFilter(event.target.value)} /> : null}
        {visibleModels.length ? <ul className="max-h-80 divide-y divide-border overflow-y-auto" aria-label={`${selectedConnection.name} models`}>
          {visibleModels.map(model => <li key={model} className="py-2 text-sm [overflow-wrap:anywhere]">{model}</li>)}
        </ul> : <StatusText>{modelNames.length ? "No matching models." : "No models available."}</StatusText>}
        {selectedConnection?.authentication === "api_key"
          ? <Disclosure key={selectedConnection.id} defaultOpen={!selectedConnection.configured}
            title={selectedConnection.configured ? "Update connection" : "Connect provider"}>
            <form className="grid gap-3" onSubmit={event => {
              event.preventDefault();
              void run(async () => {
                const secret = {
                  apiKey: key.current?.value ?? "",
                  ...(selected === "cloudflare" ? {
                    accountId: account.current?.value || undefined,
                    gatewayId: gateway.current?.value || undefined,
                    gatewayToken: gatewayToken.current?.value || undefined,
                  } : {}),
                };
                if (sharedKeys) {
                  await sharedKeys.save(selected, selectedConnection.name, secret);
                  applyStatus(await command({ operation: "status" }));
                } else applyStatus(await command({ operation: "connect", connectionId: selected, ...secret }));
                if (key.current) key.current.value = "";
                if (gatewayToken.current) gatewayToken.current.value = "";
                onSaved?.();
                setMessage(sharedKeys ? "Connected on every signed-in device. You can select this provider in model configs." : "Connected. You can select this provider in model configs.");
              });
            }}>
              <Field label="API key"><Input ref={key} type="password" autoComplete="off" required disabled={busy} /></Field>
              {selected === "cloudflare" ? <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Cloudflare account ID"><Input ref={account} required disabled={busy} /></Field>
                <Field label="Gateway ID (optional)"><Input ref={gateway} disabled={busy} /></Field>
                <Field label="Gateway token (optional)"><Input ref={gatewayToken} type="password" autoComplete="off" disabled={busy} /></Field>
              </div> : null}
              {sharedKeys ? <StatusText>The key is encrypted for each of your signed-in devices and is not shown again.</StatusText> : null}
              <div className="flex justify-end"><Button type="submit" disabled={busy}>Save connection</Button></div>
            </form>
          </Disclosure>
          : selectedConnection?.authentication === "oauth" ? selectedConnection.configured || selectedConnection.health === "signed_in"
            ? null
            : <SettingsRow title="Sign in" description={selectedConnection.reason ?? (selected === "openai-codex" ? "ChatGPT / Codex sign-in and OpenAI API billing are separate connections." : undefined)}
              control={<Button disabled={busy || Boolean(oauth)} onClick={() => startOauth(selected)}>
                {selectedConnection.health === "expired" ? `Sign in to ${selectedConnection.name}` : `Sign in with ${selectedConnection.name}`}
              </Button>} />
          : null}
      </Tabs.Panel> : null}
    </Tabs.Root> : null}
    {oauth ? <div role="status"><Notice title="Finish signing in" action={<div className="flex flex-wrap gap-2">
      <Button variant="outline" size="sm" disabled={busy} onClick={() => void copyText(oauth.userCode, "Code")}><Copy aria-hidden="true" />Copy code</Button>
      <Button variant="outline" size="sm" disabled={busy} onClick={() => window.open(oauth.verificationUrl, "_blank", "noopener,noreferrer")}><ExternalLink aria-hidden="true" />Open sign-in</Button>
      <Button variant="ghost" size="sm" disabled={busy} onClick={() => void run(async () => { await command({ operation: "oauth_cancel", connectionId: oauth.connectionId, sessionId: oauth.sessionId }); setOauth(undefined); setMessage("Sign-in cancelled."); })}>Cancel</Button>
    </div>}>
      <a className="font-medium text-foreground underline underline-offset-2" href={oauth.verificationUrl} target="_blank" rel="noreferrer">Open provider sign-in</a>
      <span className="block">Code: <code className="font-mono text-foreground">{oauth.userCode}</code></span>
      {copyFeedback ? <span className="block text-xs text-muted-foreground">{copyFeedback}</span> : null}
    </Notice></div> : null}

    {busy || message ? <SettingsFooter status={<span role="status" aria-live="polite">{busy ? "Updating models…" : message}</span>} /> : null}
  </EmbeddableSection>;
}
