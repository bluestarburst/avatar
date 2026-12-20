import {
  createHarnessId,
  harnessDescriptorSchema,
  type AssistantModelPurpose,
  type DeviceModelCatalog,
  type HermesModelReference,
  type HarnessDescriptor,
  type HermesJob,
  type RoleExecuteResult,
} from "@assistant/core/harness-fleet";
import { hermesCapabilitiesForVersion } from "./featureCapabilities.js";
import { HermesJobsApiAdapter } from "./jobsApi.js";
import { discordConfigurationEnv, discordStatusFromNative, type HermesDiscordVoiceStatus, type HermesDiscordGateway, type HermesDiscordChange, type HermesDiscordConfiguration, type HermesDiscordObservation } from "./discordGateway.js";
import type {
  HermesFeatureStatus,
  HermesJobDraft,
  HermesManagedFeature,
  HermesManagementAdapter,
  HermesManagementCapabilities,
  HermesLocalModelStatus,
  HermesProfileSummary,
} from "./managementAdapter.js";

export interface HermesDashboardManagementOptions {
  baseUrl: string;
  token: string;
  version: string;
  hostDeviceId: string;
  fetch?: typeof globalThis.fetch;
  now?: () => string;
  localModelStatus?: (profileId: string) => Promise<HermesLocalModelStatus>;
  configureLocalModel?: (profileId: string, connectionId: string, model: string, expectedProfileRevision: string) => Promise<HermesLocalModelStatus>;
  /** Nonsecret device catalog for the composer target picker (`model.catalog`). */
  modelCatalog?: (profileId: string) => Promise<DeviceModelCatalog>;
  /** Hermes-validated per-purpose assignment (`model.assign`). */
  assignModelPurpose?: (profileId: string, purpose: AssistantModelPurpose, reference: HermesModelReference) => Promise<DeviceModelCatalog>;
  /** Executes one bounded role turn on this host's Hermes (`role.execute`). */
  executeRoleTurn?: (
    profileId: string,
    prompt: string,
    modelOverride?: HermesModelReference,
    options?: { idempotencyKey?: string; timeoutMs?: number },
  ) => Promise<RoleExecuteResult>;
  /** Owner-bound, read-only probes of Hermes' TUI Gateway. */
  profileMessagingProbe?: () => Promise<NonNullable<HermesManagementCapabilities["profileMessaging"]>>;
  gatewayProbe?: (method: "voice.toggle" | "wake.status", params: Record<string, unknown>) => Promise<unknown>;
  /** Explicit host-local actions; the native bridge validates every method and argument. */
  gatewayControl?: (method: "voice.toggle" | "wake.start" | "wake.stop", params: Record<string, unknown>) => Promise<unknown>;
}

export class HermesDashboardManagementAdapter implements HermesManagementAdapter {
  private readonly baseUrl: URL;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly now: () => string;
  private readonly jobs: HermesJobsApiAdapter;
  private gatewayStart?: Promise<void>;
  private discordChanging = false;

  readonly discord: HermesDiscordGateway = {
    voice: {
      status: () => this.request("POST", "/api/plugins/assistant-native-conversation/discord-voice", undefined, { action: "status" }) as Promise<HermesDiscordVoiceStatus>,
      prepare: async observation => {
        let voice: HermesDiscordVoiceStatus | undefined;
        const gateway = await this.changeDiscord(undefined, observation, async () => {
          observation?.onProgress?.("saving");
          voice = await this.request("POST", "/api/plugins/assistant-native-conversation/discord-voice", undefined, { action: "prepare" }) as HermesDiscordVoiceStatus;
          if (!voice.prepared) throw new Error("Local speech preparation was not confirmed.");
        });
        if (!voice) throw new Error("Local speech preparation was not confirmed.");
        return { voice, gateway };
      },
    },
    status: async () => discordStatusFromNative(await this.request("GET", "/api/messaging/platforms", "default")),
    configure: (input, observation) => this.changeDiscord(input, observation),
    restart: observation => this.changeDiscord(undefined, observation),
    check: async () => {
      const result = await this.request("POST", "/api/messaging/platforms/discord/test", "default") as { message?: unknown };
      const status = await this.discord.status();
      return { status, message: status.error ?? (typeof result.message === "string" ? result.message : "Discord connection has not been verified.") };
    },
  };

  private async changeDiscord(input?: HermesDiscordConfiguration, observation: HermesDiscordObservation = {}, prepareVoice?: () => Promise<void>): Promise<HermesDiscordChange> {
    if (this.discordChanging) throw new Error("A Discord settings change is already in progress. Wait for it to finish.");
    const env = input ? discordConfigurationEnv(input) : {};
    this.discordChanging = true;
    try {
      observation.signal?.throwIfAborted();
      const current = await this.discord.status();
      const enabled = input?.enabled ?? current.enabled;
      if (!current.supported) throw new Error("This Hermes host does not support Discord setup.");
      if (prepareVoice && !enabled) throw new Error("Enable Discord communication before preparing voice.");
      if (enabled) {
        if (!env.DISCORD_BOT_TOKEN && !current.botTokenSet) throw new Error("Add a Discord bot token first.");
        if (!env.DISCORD_ALLOWED_USERS && !current.allowedUserIds.length) throw new Error("Add your Discord user ID first.");
        if (!env.DISCORD_ALLOWED_USERS) discordConfigurationEnv({ enabled: true, allowedUserIds: current.allowedUserIds });
      }
      const baseline = await this.request("GET", "/api/status", "default") as { gateway_pid?: number; gateway_updated_at?: string };
      observation.signal?.throwIfAborted();
      let restartPid: number | undefined;
      // Mutations run once. Cancellation stops observation, never replays or
      // interrupts a save between writing settings and asking Hermes to apply them.
      try {
        await prepareVoice?.();
        let hotServed = false;
        if (input) {
          observation.onProgress?.("saving");
          const saved = await this.request("PUT", "/api/messaging/platforms/discord", "default", { enabled, env }) as { ok?: boolean; hot_served?: boolean };
          if (saved?.ok !== true) throw new Error("Save was not confirmed");
          hotServed = saved.hot_served === true;
        }
        if (!hotServed) {
          observation.onProgress?.("restarting");
          const restarted = await this.request("POST", "/api/gateway/restart", "default") as { ok?: boolean; pid?: number };
          if (restarted?.ok !== true || !Number.isSafeInteger(restarted.pid) || restarted.pid! <= 0) throw new Error("Restart was not confirmed");
          restartPid = restarted.pid;
        }
      } catch {
        // Native failures can contain submitted credentials. Keep this fixed
        // and reconcile through the redacted, read-only status surface.
        throw new Error("Discord changes could not be fully confirmed. Settings may have been saved; refresh status before restarting again.");
      }
      const deadline = Date.now() + 45_000;
      let status = current;
      do {
        observation.signal?.throwIfAborted();
        try {
          let applied = restartPid === undefined;
          if (restartPid !== undefined) {
            const action = await this.request("GET", "/api/actions/gateway-restart/status", "default") as { pid?: number; running?: boolean; exit_code?: number };
            if (action.pid === restartPid) {
              if (action.running === false && typeof action.exit_code === "number" && action.exit_code !== 0) return { status: await this.discord.status(), restarting: true, outcome: "failed", message: `Hermes gateway restart failed (exit ${action.exit_code}). Your saved settings were kept.` };
              const runtime = await this.request("GET", "/api/status", "default") as typeof baseline;
              // Without an OS gateway service Hermes may turn the action child
              // into the foreground gateway. Its process then stays running;
              // native gateway identity, rather than child exit, proves startup.
              const handedOff = action.running === false && action.exit_code === 0;
              const becameGateway = action.running === true && runtime.gateway_pid === restartPid && runtime.gateway_pid !== baseline.gateway_pid;
              // A stopped/failed generation can have no PID; its native update
              // stamp still distinguishes it from retained pre-restart errors.
              applied = becameGateway || (handedOff && (!enabled || (typeof runtime.gateway_pid === "number" && runtime.gateway_pid !== baseline.gateway_pid)
                || Boolean(!runtime.gateway_pid && runtime.gateway_updated_at && runtime.gateway_updated_at !== baseline.gateway_updated_at)));
            }
          }
          status = await this.discord.status();
          if (applied) {
            observation.onProgress?.("connecting");
            if (!enabled && !status.enabled) return { status, restarting: restartPid !== undefined, outcome: "disabled", message: "Discord is off. Hermes applied the change." };
            if (enabled && status.connected) return { status, restarting: restartPid !== undefined, outcome: "connected", message: "Connected to Discord. Your settings are active." };
            if (status.error || ["fatal", "startup_failed", "error", "not_configured"].includes(status.state)) {
              return { status, restarting: restartPid !== undefined, outcome: "failed", message: status.error ?? "Hermes could not connect Discord. Review the bot setup and retry the gateway." };
            }
          }
        } catch { /* Observe temporary API unavailability during native restart; never restart again here. */ }
        await new Promise<void>((resolve, reject) => {
          const signal = observation.signal;
          const abort = () => { clearTimeout(timer); reject(signal?.reason ?? new DOMException("Aborted", "AbortError")); };
          const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, 1500);
          if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
        });
      } while (Date.now() < deadline);
      return { status, restarting: restartPid !== undefined, outcome: "pending", message: "Settings are saved, but Hermes has not confirmed the new connection yet. Status will keep refreshing. No additional restart was sent." };
    } finally { this.discordChanging = false; }
  }

  constructor(private readonly options: HermesDashboardManagementOptions) {
    this.baseUrl = new URL(options.baseUrl);
    if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(this.baseUrl.hostname)) {
      throw new Error("Hermes management must use a loopback endpoint; remote carriage belongs to OpenRTC.");
    }
    if (!options.token.trim()) throw new Error("Hermes management token is required.");
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? (() => new Date().toISOString());
    this.jobs = new HermesJobsApiAdapter({
      baseUrl: options.baseUrl,
      token: options.token,
      surface: "dashboard",
      fetch: this.fetchImpl,
      harnessIdForProfile: (profileId) => createHarnessId(options.hostDeviceId, profileId),
    });
  }

  async capabilities(): Promise<HermesManagementCapabilities> {
    const capabilities = hermesCapabilitiesForVersion(this.options.version);
    const profileMessaging = await this.options.profileMessagingProbe?.().catch(() => ({ version: 1 as const, supported: false, isolatedModels: false, localWorkerOnly: true }));
    return {
      ...capabilities,
      ...(profileMessaging ? { profileMessaging } : {}),
      jobsSurface: capabilities.jobsApi ? "dashboard-compatibility" : "unavailable",
    };
  }

  async harnesses(hostDeviceId: string, authorityEpoch: string): Promise<HarnessDescriptor[]> {
    if (hostDeviceId !== this.options.hostDeviceId) throw new Error("Hermes management host identity changed; create a new adapter authority.");
    const profiles = await this.listProfiles();
    const capabilities = await this.capabilities();
    return Promise.all(profiles.map(async (profile) => {
      // Wake and voice depend on the Gateway and this profile's microphone
      // ownership. Static Hermes version checks cannot advertise them.
      const featureStatuses = await this.featureStatus(profile.profileId).catch(() => []);
      const available = new Set(featureStatuses.filter((status) => status.supported).map((status) => status.feature));
      const features = [
        "chat", "memory", "skills",
        ...(capabilities.jobsApi ? ["jobs"] : []),
        ...(available.has("wake_word") ? ["wake_word"] : []),
        ...(available.has("voice_mode") ? ["voice_mode"] : []),
        ...(available.has("computer_use") ? ["computer_use"] : []),
        ...(capabilities.localModels ? ["local_model"] : []),
      ];
      return harnessDescriptorSchema.parse({
        harnessId: createHarnessId(hostDeviceId, profile.profileId),
        profileId: profile.profileId,
        hostDeviceId,
        authorityEpoch,
        displayName: profile.displayName,
        status: profile.gatewayRunning ? "ready" : "stopped",
        features,
        hermesVersion: this.options.version,
        modelLabel: profile.model,
        revision: 0,
        updatedAt: this.now(),
      });
    }));
  }

  async listProfiles(): Promise<HermesProfileSummary[]> {
    const result = await this.request("GET", "/api/profiles") as Record<string, unknown>;
    const profiles = Array.isArray(result.profiles) ? result.profiles : [];
    return profiles.map(normalizeProfile);
  }

  async createProfile(profileId: string, displayName: string): Promise<HermesProfileSummary> {
    await this.request("POST", "/api/profiles", undefined, { name: profileId, description: displayName });
    return this.requireProfile(profileId);
  }

  async startProfile(profileId: string): Promise<HermesProfileSummary> {
    await this.request("POST", "/api/gateway/start", profileId);
    return this.requireProfile(profileId);
  }

  async stopProfile(profileId: string): Promise<HermesProfileSummary> {
    await this.request("POST", "/api/gateway/stop", profileId);
    return this.requireProfile(profileId);
  }

  listJobs(profileId: string): Promise<HermesJob[]> { return this.jobs.list(profileId); }
  getJob(profileId: string, jobId: string): Promise<HermesJob> { return this.jobs.get(profileId, jobId); }
  async createJob(profileId: string, draft: HermesJobDraft): Promise<HermesJob> {
    if (draft.enabled !== false) await this.ensureJobScheduler(profileId);
    return this.jobs.create(profileId, draft);
  }
  async updateJob(profileId: string, jobId: string, expectedRevision: number, patch: Partial<HermesJobDraft>): Promise<HermesJob> {
    if (patch.enabled === true) await this.ensureJobScheduler(profileId);
    return this.jobs.update(profileId, jobId, expectedRevision, patch);
  }
  deleteJob(profileId: string, jobId: string, expectedRevision: number): Promise<void> {
    return this.jobs.delete(profileId, jobId, expectedRevision);
  }
  pauseJob(profileId: string, jobId: string, expectedRevision: number): Promise<HermesJob> {
    return this.jobs.pause(profileId, jobId, expectedRevision);
  }
  async resumeJob(profileId: string, jobId: string, expectedRevision: number): Promise<HermesJob> {
    await this.ensureJobScheduler(profileId);
    return this.jobs.resume(profileId, jobId, expectedRevision);
  }
  async runJob(profileId: string, jobId: string, expectedRevision: number): Promise<HermesJob> {
    await this.ensureJobScheduler(profileId);
    return this.jobs.run(profileId, jobId, expectedRevision);
  }

  private async ensureJobScheduler(profileId: string): Promise<void> {
    const profile = (await this.listProfiles()).find((item) => item.profileId === profileId);
    if (!profile) throw new Error(`Hermes profile ${profileId} is unavailable.`);
    if (profile.gatewayRunning) return;
    // Hermes owns the scheduler inside its one host gateway. Its dashboard
    // start action installs/starts that gateway; a named profile must not
    // launch a competing per-profile process.
    if (!this.gatewayStart) {
      const start = this.request("POST", "/api/gateway/start", "default")
        .then(() => this.waitForGateway("default"));
      this.gatewayStart = start;
      void start.finally(() => {
        if (this.gatewayStart === start) this.gatewayStart = undefined;
      }).catch(() => {});
    }
    await this.gatewayStart;
    if (profileId !== "default") await this.waitForGateway(profileId);
  }

  private async waitForGateway(profileId: string): Promise<void> {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const profile = (await this.listProfiles()).find((item) => item.profileId === profileId);
      if (profile?.gatewayRunning) return;
      if (attempt < 29) await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    throw new Error(`Hermes gateway did not become ready for ${profileId}; the scheduled job was not changed.`);
  }

  async featureStatus(profileId: string): Promise<HermesFeatureStatus[]> {
    const capabilities = await this.capabilities();
    const config = await this.request("GET", "/api/config", profileId) as Record<string, unknown>;
    let computer: Record<string, unknown> = {};
    let computerStatusUnavailable = false;
    if (capabilities.computerUse) {
      try {
        computer = await this.request("GET", "/api/tools/computer-use/status", profileId) as Record<string, unknown>;
      } catch {
        computerStatusUnavailable = true;
      }
    }
    const computerEnabled = acpToolsets(config).includes("computer_use")
      && !disabledToolsets(config).includes("computer_use");
    const [voiceProbe, wakeProbe] = this.options.gatewayProbe
      ? await Promise.allSettled([
        this.options.gatewayProbe("voice.toggle", { action: "status", profile: profileId }),
        this.options.gatewayProbe("wake.status", { surface: "gui", profile: profileId }),
      ])
      : [undefined, undefined];
    const voice = voiceProbe?.status === "fulfilled" && isRecord(voiceProbe.value) ? voiceProbe.value : null;
    const wake = wakeProbe?.status === "fulfilled" && isRecord(wakeProbe.value) ? wakeProbe.value : null;
    const voiceSupported = Boolean(this.options.gatewayControl && voice?.available === true);
    const wakeSupported = Boolean(this.options.gatewayControl && wake?.available === true
      && wake?.capture === "local" && wake?.local_input_available === true);
    return [
      wake ? {
        feature: "wake_word",
        supported: wakeSupported,
        configured: wake.enabled === true,
        running: wake.listening === true && wake.owned_by_caller === true,
        reason: typeof wake.hint === "string" && wake.hint ? wake.hint
          : wake.capture === "client" ? "This host requires client microphone streaming for wake detection."
          : wake.owner_surface != null && wake.owner_surface !== "gui" ? "Another Hermes surface owns wake detection."
          : wakeSupported ? "Hermes owns wake detection on this device."
          : "Hermes wake detection needs a local microphone on this host.",
        configuration: wake,
      } : feature("wake_word", capabilities.wakeWord, config.wake_word,
        probeFailureReason(wakeProbe, capabilities.unsupportedReasons.wake_word)),
      voice ? {
        feature: "voice_mode",
        supported: voiceSupported,
        configured: voice.enabled === true,
        running: false,
        reason: typeof voice.details === "string" && voice.details ? voice.details
          : voiceSupported ? "Hermes handles recording and transcription on this device."
          : "Hermes voice is unavailable on this host.",
        configuration: voice,
      } : feature("voice_mode", capabilities.voiceMode, config.voice,
        probeFailureReason(voiceProbe, capabilities.unsupportedReasons.voice_mode)),
      {
        feature: "computer_use",
        supported: capabilities.computerUse,
        configured: computerEnabled,
        running: computerEnabled && computer.ready === true,
        reason: capabilities.computerUse
          ? computerUseReadinessReason(computer, computerStatusUnavailable)
          : capabilities.unsupportedReasons.computer_use,
        configuration: {
          enabled: computerEnabled,
          installed: computer.installed === true,
          ready: computer.ready === true,
          canGrant: computer.can_grant === true,
          accessibility: typeof computer.accessibility === "boolean" ? computer.accessibility : null,
          screenRecording: typeof computer.screen_recording === "boolean" ? computer.screen_recording : null,
        },
      },
    ];
  }

  async configureFeature(
    profileId: string,
    featureName: HermesManagedFeature,
    configuration: Record<string, unknown>,
  ): Promise<HermesFeatureStatus> {
    if (featureName === "voice_mode" || featureName === "wake_word") {
      if (!this.options.gatewayControl || !this.options.gatewayProbe) {
        throw new Error("Hermes voice and wake controls require the local desktop host.");
      }
      if (typeof configuration.enabled !== "boolean") {
        throw new Error("Hermes voice and wake controls require an enabled boolean.");
      }
      if (featureName === "voice_mode") {
        if (!configuration.enabled) {
          const wake = await this.options.gatewayProbe("wake.status", { surface: "gui", profile: profileId });
          if (isRecord(wake) && wake.enabled === true) {
            await this.options.gatewayControl("wake.stop", { persist: true, profile: profileId });
          }
        }
        await this.options.gatewayControl("voice.toggle", {
          action: configuration.enabled ? "on" : "off",
          profile: profileId,
        });
      } else if (configuration.enabled) {
        const voice = await this.options.gatewayProbe("voice.toggle", { action: "status", profile: profileId });
        if (!isRecord(voice) || voice.enabled !== true) {
          await this.options.gatewayControl("voice.toggle", { action: "on", profile: profileId });
        }
        await this.options.gatewayControl("wake.start", {
          surface: "gui", persist: true, client_capture: false, profile: profileId,
        });
      } else {
        await this.options.gatewayControl("wake.stop", { persist: true, profile: profileId });
      }
      const status = (await this.featureStatus(profileId)).find((item) => item.feature === featureName);
      if (!status) throw new Error(`Hermes did not return ${featureName} status after configuration.`);
      return status;
    }
    const capabilities = await this.capabilities();
    if (!capabilities.computerUse) throw new Error("Hermes computer_use is not supported on this host.");
    if (configuration.requestPermissions === true) {
      await this.request("POST", "/api/tools/computer-use/permissions/grant", profileId);
    } else {
      if (typeof configuration.enabled !== "boolean") {
        throw new Error("Computer Use configuration requires an enabled boolean.");
      }
      const config = await this.request("GET", "/api/config", profileId) as Record<string, unknown>;
      const current = acpToolsets(config);
      const disabled = disabledToolsets(config);
      const next = configuration.enabled
        ? [...new Set([...current, "computer_use"])]
        : current.filter((toolset) => toolset !== "computer_use");
      const nextDisabled = configuration.enabled
        ? disabled.filter((toolset) => toolset !== "computer_use") : disabled;
      if (next.join("\0") !== current.join("\0") || nextDisabled.length !== disabled.length) {
        await this.request("PUT", "/api/config", profileId, {
          profile: profileId,
          config: {
            platform_toolsets: { acp: next },
            ...(nextDisabled.length === disabled.length ? {} : { agent: { disabled_toolsets: nextDisabled } }),
          },
        });
      }
      if (configuration.enabled) {
        const computer = await this.request("GET", "/api/tools/computer-use/status", profileId) as Record<string, unknown>;
        if (computer.installed === false) {
          // Let Hermes run its own driver post-setup hook. The ACP toggle
          // alone cannot install cua-driver on a new host.
          await this.request("POST", "/api/tools/toolsets/computer_use/post-setup", profileId, {
            profile: profileId,
            key: "cua_driver",
          });
        }
      }
    }
    const statuses = await this.featureStatus(profileId);
    const status = statuses.find((item) => item.feature === featureName);
    if (!status) throw new Error(`Hermes did not return ${featureName} status after configuration.`);
    return status;
  }

  async modelStatus(profileId: string): Promise<HermesLocalModelStatus> {
    if (!this.options.localModelStatus) {
      return {
        supported: false,
        provider: "ollama",
        availableModels: [],
        reason: "This Hermes host does not expose a local-model manager.",
      };
    }
    return this.options.localModelStatus(profileId);
  }

  async configureModel(profileId: string, connectionId: string, model: string, expectedProfileRevision: string): Promise<HermesLocalModelStatus> {
    if (!this.options.configureLocalModel) {
      throw new Error("This Hermes host does not expose local-model configuration.");
    }
    return this.options.configureLocalModel(profileId, connectionId, model, expectedProfileRevision);
  }

  async modelCatalog(profileId: string): Promise<DeviceModelCatalog> {
    if (!this.options.modelCatalog) throw new Error("This Hermes host does not expose a model catalog.");
    return this.options.modelCatalog(profileId);
  }

  async assignModelPurpose(profileId: string, purpose: AssistantModelPurpose, reference: HermesModelReference): Promise<DeviceModelCatalog> {
    if (!this.options.assignModelPurpose) throw new Error("This Hermes host does not expose model assignments.");
    return this.options.assignModelPurpose(profileId, purpose, reference);
  }

  async executeRoleTurn(
    profileId: string,
    prompt: string,
    modelOverride?: HermesModelReference,
    options?: { idempotencyKey?: string; timeoutMs?: number },
  ): Promise<RoleExecuteResult> {
    if (!this.options.executeRoleTurn) throw new Error("This Hermes host does not expose role execution.");
    return this.options.executeRoleTurn(profileId, prompt, modelOverride, options);
  }

  private async requireProfile(profileId: string): Promise<HermesProfileSummary> {
    const profile = (await this.listProfiles()).find((item) => item.profileId === profileId);
    if (!profile) throw new Error(`Hermes profile '${profileId}' was not returned after the operation.`);
    return profile;
  }

  private async request(method: string, path: string, profileId?: string, body?: unknown): Promise<unknown> {
    const url = new URL(path, this.baseUrl);
    if (profileId) url.searchParams.set("profile", profileId);
    const response = await this.fetchImpl(url, {
      method,
      headers: {
        authorization: `Bearer ${this.options.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Hermes management ${method} ${path} failed (${response.status}): ${(await response.text()).slice(0, 512)}`);
    if (response.status === 204) return undefined;
    return response.json();
  }
}

function computerUseReadinessReason(status: Record<string, unknown>, unavailable: boolean): string | undefined {
  if (unavailable) return "Hermes could not read the Computer Use status. Recheck the host connection.";
  if (status.installed === false) return "CuaDriver is not installed on this host.";
  if (status.ready === true) return undefined;
  if (status.can_grant === true) {
    const missing = [
      status.accessibility === false ? "Accessibility" : null,
      status.screen_recording === false ? "Screen Recording" : null,
    ].filter((value): value is string => value !== null);
    if (missing.length) return `CuaDriver needs ${missing.join(" and ")} permission${missing.length > 1 ? "s" : ""}.`;
    if (status.accessibility == null || status.screen_recording == null) {
      return "CuaDriver permissions have not been verified. Use Permissions to grant or check access.";
    }
  }
  if (status.ready === false) return "CuaDriver is installed but is not ready to control this host.";
  return "CuaDriver readiness could not be verified. Recheck after the driver starts.";
}

function acpToolsets(config: Record<string, unknown>): string[] {
  const platforms = config.platform_toolsets;
  if (platforms === undefined || platforms === null) return ["hermes-acp"];
  if (typeof platforms !== "object" || Array.isArray(platforms)) {
    throw new Error("Hermes platform toolset configuration is invalid.");
  }
  const acp = (platforms as Record<string, unknown>).acp;
  if (acp === undefined || acp === null) return ["hermes-acp"];
  return parseToolsetList(acp, "Hermes ACP toolset configuration is invalid.");
}

function disabledToolsets(config: Record<string, unknown>): string[] {
  const agent = config.agent;
  if (agent === undefined || agent === null) return [];
  if (typeof agent !== "object" || Array.isArray(agent)) {
    throw new Error("Hermes agent configuration is invalid.");
  }
  const disabled = (agent as Record<string, unknown>).disabled_toolsets;
  if (disabled === undefined || disabled === null || disabled === "") return [];
  return parseToolsetList(disabled, "Hermes disabled toolset configuration is invalid.", true);
}

function parseToolsetList(value: unknown, error: string, allowScalar = false): string[] {
  if (Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim())) {
    return value;
  }
  if (typeof value === "string" && value.trim().startsWith("[")) {
    // Older Hermes config-set releases stored a Python list literal as text.
    // Toolset identifiers cannot contain quotes, so normalize that form.
    const literal = value.trim();
    if (/^\[(?:\s*['"][A-Za-z0-9_.:-]+['"]\s*(?:,\s*['"][A-Za-z0-9_.:-]+['"]\s*)*)?\]$/.test(literal)) {
      try {
        const parsed: unknown = JSON.parse(literal.replaceAll("'", '"'));
        if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string" && item.trim())) {
          return parsed;
        }
      } catch { /* An invalid list must not be overwritten by a configuration save. */ }
    }
  }
  if (allowScalar && typeof value === "string" && /^[A-Za-z0-9_.:-]+$/.test(value.trim())) {
    return [value.trim()];
  }
  throw new Error(error);
}

function normalizeProfile(value: unknown): HermesProfileSummary {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Hermes returned an invalid profile.");
  const raw = value as Record<string, unknown>;
  if (typeof raw.name !== "string" || !raw.name.trim()) throw new Error("Hermes profile name is missing.");
  const description = typeof raw.description === "string" && raw.description.trim() ? raw.description.trim() : undefined;
  return {
    profileId: raw.name.trim(),
    displayName: description ?? raw.name.trim(),
    description,
    active: raw.is_default === true,
    model: typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : undefined,
    gatewayRunning: raw.gateway_running === true,
  };
}

function feature(name: HermesManagedFeature, supported: boolean, value: unknown, reason?: string): HermesFeatureStatus {
  const configuration = value && typeof value === "object" && !Array.isArray(value)
    ? structuredClone(value as Record<string, unknown>)
    : undefined;
  return {
    feature: name,
    supported,
    configured: Boolean(configuration && Object.keys(configuration).length),
    running: typeof configuration?.running === "boolean" ? configuration.running : undefined,
    reason: supported ? undefined : reason,
    configuration,
  };
}

function probeFailureReason(probe: PromiseSettledResult<unknown> | undefined, fallback?: string): string | undefined {
  if (probe?.status !== "rejected") return fallback;
  const message = probe.reason instanceof Error ? probe.reason.message
    : typeof probe.reason === "string" ? probe.reason : "Hermes Gateway status could not be read.";
  return message.slice(0, 512);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
