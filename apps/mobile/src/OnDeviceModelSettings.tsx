import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, SelectControl, SettingsRow, SettingsSection, Textarea } from "@assistant/ui";
import {
  evaluateRoleModelOptions,
  evaluateTinyModelHostOptions,
  formatMemoryGb,
  modelReferenceLabel,
  sameModelReference,
  type DeviceModelCatalog,
  type EvaluatedRoleModelOption,
  type ProfileRoleRoute,
  type RoleExecuteResult,
  type RoleExecutionCallInput,
  type RoleModelAssignmentInput,
  type RoleRoutingConfiguration,
} from "@assistant/core/harness-fleet";
import {
  onDeviceCapability,
  qualificationLabel,
  type OnDeviceGeneration,
  type OnDeviceModelClient,
  type OnDeviceModelStatus,
} from "./onDeviceModel.js";
import {
  dispatchMobileProfileRoleTurn,
  effectiveMobileRoleRouting,
  mobileRoleOutcomeLabel,
  mobileRoutingDevices,
  profileRouteFor,
  withProfileRoute,
  type MobileRoleRoutingStorage,
  type MobileRoutingHost,
} from "./mobileRoleRouting.js";

export interface OnDeviceModelSettingsProps {
  client?: OnDeviceModelClient;
  storage?: MobileRoleRoutingStorage;
  phoneDeviceId: string;
  host?: MobileRoutingHost;
  hostCatalog?: DeviceModelCatalog;
  profiles: readonly { profileId: string; displayName: string }[];
  executeRemote(input: RoleExecutionCallInput): Promise<RoleExecuteResult>;
  active: boolean;
}

const NONE = "none";

function optionId(deviceId: string, option: Pick<EvaluatedRoleModelOption, "reference">): string {
  return [deviceId, option.reference.connectionId, option.reference.model].join("::");
}

export function OnDeviceModelSettings({ client, storage, phoneDeviceId, host, hostCatalog, profiles, executeRemote, active }: OnDeviceModelSettingsProps) {
  const [status, setStatus] = useState<OnDeviceModelStatus>();
  const [wiring, setWiring] = useState(false);
  const [statusError, setStatusError] = useState("");
  const [busy, setBusy] = useState<"" | "install" | "remove">("");
  const [stored, setStored] = useState<RoleRoutingConfiguration>();
  const [profileId, setProfileId] = useState(profiles[0]?.profileId ?? "default");
  const [prompt, setPrompt] = useState("");
  const [reply, setReply] = useState("");
  const [replyLabel, setReplyLabel] = useState("");
  const [metrics, setMetrics] = useState<OnDeviceGeneration>();
  const [turnBusy, setTurnBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const refresh = useCallback(async () => {
    if (!client) return;
    try {
      const [next, override] = await Promise.all([client.status(), client.wiringOverride()]);
      if (!mounted.current) return;
      setStatus(next);
      setWiring(override);
      setStatusError("");
    } catch (error) {
      if (mounted.current) setStatusError(error instanceof Error ? error.message : String(error));
    }
  }, [client]);

  // Status only: nothing downloads or loads until the person asks.
  useEffect(() => {
    if (!active) return;
    void refresh();
    // The native side unloads on background and memory warnings; show it on return.
    const onVisible = () => { if (document.visibilityState === "visible") void refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [active, refresh]);
  useEffect(() => {
    if (!active || !storage) return;
    void storage.loadRoleRouting().then((routing) => { if (mounted.current) setStored(routing); }).catch(() => undefined);
  }, [active, storage]);
  useEffect(() => {
    if (!profiles.some((profile) => profile.profileId === profileId) && profiles[0]) setProfileId(profiles[0].profileId);
  }, [profiles, profileId]);

  const capability = useMemo(() => onDeviceCapability(status, wiring), [status, wiring]);
  const routing = useMemo(
    () => effectiveMobileRoleRouting(stored, profiles.map((profile) => profile.profileId), host, hostCatalog),
    [stored, profiles, host, hostCatalog],
  );
  const devices = useMemo(() => mobileRoutingDevices(host, phoneDeviceId, capability), [host, phoneDeviceId, capability]);
  const assignments = useMemo(() => Object.fromEntries(Object.entries(routing.profiles)
    .map(([id, route]) => [id, { deviceId: route.primary.deviceId, model: route.primary.model } satisfies RoleModelAssignmentInput])), [routing]);
  const route = routing.profiles[profileId];
  const phoneHost = { deviceId: phoneDeviceId, displayName: capability?.deviceLabel ?? "this iPhone", status: "online" as const };

  const options = (slot: "primary" | "backup") => {
    const desktop = host && hostCatalog
      ? evaluateRoleModelOptions(profileId, { deviceId: host.deviceId, displayName: host.displayName, status: host.online ? "online" : "offline" }, hostCatalog, assignments)
        .map((option) => ({ deviceId: host.deviceId, option, label: `${host.displayName} · ${option.label}` }))
      : [];
    const current = slot === "primary" ? route?.primary : route?.backup;
    if (host && current?.deviceId === host.deviceId && !desktop.some(({ option }) => sameModelReference(option.reference, current.model))) {
      desktop.unshift({ deviceId: host.deviceId, label: `${host.displayName} · ${modelReferenceLabel(current.model, hostCatalog)}`, option: {
        reference: current.model, label: current.model.model, kind: "local", connectionName: "", ready: true, selectable: true,
      } });
    }
    const phone = evaluateTinyModelHostOptions(profileId, slot, phoneHost, status, capability, assignments)
      .map((option) => ({ deviceId: phoneDeviceId, option, label: `This device · ${option.label}` }));
    return [...desktop, ...phone];
  };
  // Dropdowns list only what can run: options that are not selectable, and
  // uncurated local tags such as QA builds, are left out unless already chosen.
  const isChosen = (deviceId: string, option: ReturnType<typeof options>[number]["option"]) =>
    [route?.primary, route?.backup].some((target) => target?.deviceId === deviceId && sameModelReference(target.model, option.reference));
  const toField = (entries: ReturnType<typeof options>) => entries
    .filter(({ deviceId, option }) => isChosen(deviceId, option) || (option.selectable
      && !(option.kind === "local" && option.reference.provider === "ollama" && option.label === option.reference.model)))
    .map(({ deviceId, option, label }) => ({
      id: optionId(deviceId, option),
      label,
      description: option.fitBadge,
    }));
  const hiddenNote = (entries: ReturnType<typeof options>) => {
    const hidden = entries.filter(({ deviceId, option }) => !option.selectable && !isChosen(deviceId, option));
    const reason = hidden.find(({ option }) => option.disabledReason)?.option.disabledReason;
    return hidden.length > 0 && reason ? <p className="text-xs text-muted-foreground">{`${hidden.length} hidden · ${reason}`}</p> : null;
  };
  const primaryOptions = options("primary");
  const backupOptions = options("backup");
  const selectedId = (target: ProfileRoleRoute["primary"] | undefined) => target ? [target.deviceId, target.model.connectionId, target.model.model].join("::") : "";
  const findTarget = (entries: ReturnType<typeof options>, id: string) => {
    const entry = entries.find(({ deviceId, option }) => optionId(deviceId, option) === id && option.selectable);
    return entry ? { deviceId: entry.deviceId, model: entry.option.reference } : undefined;
  };

  async function saveRoute(primary: ProfileRoleRoute["primary"] | undefined, backup: ProfileRoleRoute["backup"] | undefined) {
    if (!primary) return;
    const next = withProfileRoute(stored, profileId, profileRouteFor(primary, backup));
    setStored(next);
    try { await storage?.saveRoleRouting(next); } catch (error) {
      setStatusError(error instanceof Error ? error.message : String(error));
    }
  }

  async function runModelAction(kind: "install" | "remove") {
    if (!client) return;
    setBusy(kind);
    setStatusError("");
    try {
      const next = kind === "install" ? await client.install() : await client.remove();
      if (mounted.current) setStatus(next);
    } catch (error) {
      if (mounted.current) setStatusError(error instanceof Error ? error.message : String(error));
      await refresh();
    } finally {
      if (mounted.current) setBusy("");
    }
  }

  async function sendTurn() {
    if (!client || !prompt.trim()) return;
    setTurnBusy(true);
    setReply("");
    setReplyLabel("");
    setMetrics(undefined);
    try {
      const outcome = await dispatchMobileProfileRoleTurn({
        profileId, prompt, routing, devices, catalogs: host && hostCatalog ? { [host.deviceId]: hostCatalog } : {},
        phoneDeviceId, executeRemote, onDevice: client,
        onDelta: (text) => { if (mounted.current) setReply((current) => current + text); },
      });
      if (!mounted.current) return;
      if (outcome.status === "unavailable") {
        setReplyLabel(outcome.notice);
      } else {
        setReply(outcome.replyText);
        setReplyLabel(mobileRoleOutcomeLabel(outcome) ?? `Answered by ${host?.displayName ?? "your desktop"}.`);
        setMetrics(outcome.generation);
      }
    } catch (error) {
      if (mounted.current) setReplyLabel(error instanceof Error ? error.message : String(error));
    } finally {
      if (mounted.current) setTurnBusy(false);
      void refresh();
    }
  }

  const sizeLabel = status ? `${(status.model.bytes / 1_000_000).toFixed(0)} MB download · ${formatMemoryGb(status.model.estimatedPeakBytes)} RAM` : "";
  const canInstall = Boolean(capability && capability.qualification !== "unqualified" && status?.runtimeSupported);

  return <>
    <SettingsSection title="On-device model" description="One small model with no tools. Your desktop still handles anything that needs Hermes.">
      <div className="rounded-lg border border-border/70 bg-surface/60 p-3 text-sm" role="status" aria-label="On-device model status">
        <div className="flex items-center justify-between gap-2">
          <strong className="text-foreground">{status?.model.label ?? "On-device model"}</strong>
          <span className="text-xs font-medium text-foreground">{qualificationLabel(capability)}</span>
        </div>
        {sizeLabel ? <p className="mt-1 text-xs text-muted-foreground">{sizeLabel}</p> : null}
        <p className="mt-1 text-xs text-muted-foreground">{
          !client ? "On-device replies need the native app."
            : capability?.selectable ? (status?.loaded ? "Ready · loaded" : "Ready · loads when it answers")
              : capability?.reason ?? (status ? "" : "Checking this device…")
        }</p>
        {capability?.qualification === "wiring-test-only" ? <p className="mt-1 text-xs text-muted-foreground">Debug wiring run. Simulator results never count as qualification.</p> : null}
        {status?.unloadReason ? <p className="mt-1 text-xs text-muted-foreground">Last unloaded: {status.unloadReason}.</p> : null}
        <div className="mt-2 flex flex-wrap gap-2">
          {status?.installed
            ? <Button type="button" size="sm" variant="ghost" disabled={Boolean(busy)} onClick={() => void runModelAction("remove")}>{busy === "remove" ? "Removing…" : "Remove"}</Button>
            : <Button type="button" size="sm" variant="secondary" disabled={!canInstall || Boolean(busy)} onClick={() => void runModelAction("install")}>{busy === "install" ? "Downloading…" : "Download"}</Button>}
        </div>
        {statusError ? <p role="alert" className="mt-2 text-xs text-destructive">{statusError}</p> : null}
      </div>
    </SettingsSection>
    <SettingsSection title="Profile hosts" description="Each profile runs on your desktop. The on-device model can be an offline backup, or the host for lightweight chat you turn on.">
      {profiles.length > 1 ? <SettingsRow title="Profile"
        control={<SelectControl label="Profile" value={profileId} onChange={setProfileId}
          options={profiles.map((profile) => ({ id: profile.profileId, label: profile.displayName }))} />} /> : null}
      <SettingsRow title="Host"
        control={<SelectControl label="Host" value={selectedId(route?.primary)} onChange={(id) => void saveRoute(findTarget(primaryOptions, id), route?.backup)}
          options={toField(primaryOptions)} disabled={primaryOptions.length === 0} />} />
      {hiddenNote(primaryOptions)}
      {!route ? <p className="text-xs text-muted-foreground">{host ? "Loading your desktop’s models…" : "Connect to your desktop host to choose a host."}</p> : null}
      <SettingsRow title="Offline backup"
        control={<SelectControl label="Offline backup" value={route?.backup ? selectedId(route.backup) : NONE}
          onChange={(id) => void saveRoute(route?.primary, id === NONE ? undefined : findTarget(backupOptions, id))}
          disabled={!route}
          options={[{ id: NONE, label: "No backup", description: "Turns wait for your desktop." },
            ...toField(backupOptions.filter(({ deviceId }) => deviceId !== route?.primary.deviceId))]} />} />
      <Textarea aria-label="Profile turn prompt" value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder="Try a turn for this profile" rows={2} />
      <div className="flex gap-2">
        <Button type="button" size="sm" variant="secondary" disabled={turnBusy || !prompt.trim()} onClick={() => void sendTurn()}>{turnBusy ? "Answering…" : "Send"}</Button>
        {turnBusy ? <Button type="button" size="sm" variant="ghost" onClick={() => void client?.cancel()}>Stop</Button> : null}
      </div>
      {reply || replyLabel ? <div className="rounded-lg border border-border/70 p-3 text-sm" aria-label="Profile turn reply">
        {replyLabel ? <p className="text-xs font-medium text-muted-foreground">{replyLabel}</p> : null}
        {reply ? <p className="mt-1 whitespace-pre-wrap">{reply}</p> : null}
        {metrics ? <p className="mt-2 text-xs text-muted-foreground">
          {`TTFT ${metrics.firstTokenMs.toFixed(0)} ms · ${metrics.tokensPerSecond.toFixed(1)} tok/s · app memory ${formatMemoryGb(metrics.peakAppMemoryBytes)}${metrics.qualification === "wiring-test-only" ? " · wiring only" : ""}`}
        </p> : null}
      </div> : null}
    </SettingsSection>
  </>;
}
