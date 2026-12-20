import { useEffect, useState } from "react";
import {
  DEFAULT_AGENT_ID,
  profileModelConfigId,
  firstReachable,
  type ModelConfig,
  type NativeReplicationStore,
  type ProfileTemplate,
} from "@assistant/core/conversation";
import { cn } from "./lib/utils.js";

export interface ActiveChatDiagnostics {
  profileName?: string;
  hostName?: string;
  engineModel?: string;
}

interface ModelConfigReplica {
  store: Pick<NativeReplicationStore, "modelConfigs">;
  subscribe(listener: () => void): () => void;
}

const EMPTY_MODEL_CONFIGS: ReadonlyMap<string, ModelConfig> = new Map();

export function useModelConfigs(replica: ModelConfigReplica | undefined): ReadonlyMap<string, ModelConfig> {
  const [snapshot, setSnapshot] = useState<{ source: ModelConfigReplica; configs: ReadonlyMap<string, ModelConfig> }>();
  useEffect(() => {
    if (!replica || typeof replica.store?.modelConfigs !== "function") return;
    let sequence = 0;
    const reload = () => {
      const reading = ++sequence;
      void replica.store.modelConfigs().then(rows => {
        if (reading !== sequence) return;
        const configs = new Map(rows.flatMap(row => row.kind === "model_config_put"
          ? [[row.configId, { configId: row.configId, name: row.name, entries: row.entries }] as const] : []));
        setSnapshot({ source: replica, configs });
      }, () => undefined);
    };
    const unsubscribe = replica.subscribe(reload);
    reload();
    return () => { sequence++; unsubscribe(); };
  }, [replica]);
  return snapshot && snapshot.source === replica ? snapshot.configs : EMPTY_MODEL_CONFIGS;
}

export function resolveChatDiagnostics(input: {
  profileId?: string;
  profileTemplates: ReadonlyMap<string, ProfileTemplate>;
  modelConfigs: ReadonlyMap<string, ModelConfig>;
  localDeviceId?: string;
  localDisplayName?: string;
  connectedDeviceIds?: ReadonlySet<string>;
  deviceName(deviceId: string): string | undefined;
  fallbackEngine?: string;
  fallbackModel?: string;
}): ActiveChatDiagnostics {
  const baseProfileId = input.profileId?.split(":task:")[0] || input.profileId;
  const template = baseProfileId ? input.profileTemplates.get(baseProfileId) : undefined;
  const profileName = template?.displayName ?? (baseProfileId === DEFAULT_AGENT_ID ? "Avatar" : baseProfileId);
  // No borrowed Default: a specialist whose config is unknown shows no model, not Avatar's.
  const configId = profileModelConfigId(baseProfileId ?? "", template);
  const config = configId ? input.modelConfigs.get(configId) : undefined;
  const pinnedHostId = template?.spawnDeviceIds[0];

  const entry = config
    ? (pinnedHostId
      ? firstReachable(config, candidate => candidate.kind === "cloud" || candidate.deviceId === pinnedHostId)
      : firstReachable(config, candidate =>
        candidate.kind === "cloud"
        || candidate.deviceId === input.localDeviceId
        || Boolean(input.connectedDeviceIds?.has(candidate.deviceId))))
      ?? config.entries[0]
    : undefined;

  const hostDeviceId = pinnedHostId ?? (entry?.kind === "local" ? entry.deviceId : input.localDeviceId);
  const hostName = (hostDeviceId ? input.deviceName(hostDeviceId) : undefined)
    ?? (hostDeviceId === input.localDeviceId ? input.localDisplayName : undefined)
    ?? input.localDisplayName;

  const engineModel = entry?.kind === "local"
    ? `${entry.engine} · ${entry.model}`
    : entry?.kind === "cloud"
      ? `${entry.provider} · ${entry.model}`
      : input.fallbackModel
        ? `${input.fallbackEngine || "ollama"} · ${input.fallbackModel}`
        : undefined;

  return { profileName, hostName, engineModel };
}

/** Where the newest reply ran and how fast, as that reply recorded it. */
export interface LatestReplyDiagnostics {
  speed?: string;
  speedTitle?: string;
  routeText?: string;
}

export function ChatDiagnosticsBar({
  profileName,
  hostName,
  engineModel,
  reply,
  className,
}: ActiveChatDiagnostics & { reply?: LatestReplyDiagnostics; className?: string }) {
  // The reply's own route says what actually ran; the profile's config only what would.
  const route = reply?.routeText ? [reply.routeText] : [hostName, engineModel];
  const segments = [profileName, ...route].filter((value): value is string => Boolean(value?.trim()));
  if (segments.length === 0 && !reply?.speed) return null;
  return (
    <div
      data-slot="chat-diagnostics-bar"
      role="status"
      aria-label="Chat diagnostics"
      className={cn(
        "inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-0.5 rounded-full border border-border bg-popover/90 px-3 py-1 font-mono text-[11px] leading-4 text-muted-foreground shadow-sm backdrop-blur-sm",
        className,
      )}
    >
      {segments.map((segment, index) => (
        <span key={`${index}:${segment}`} className="inline-flex min-w-0 items-center gap-2">
          {index > 0 ? <span aria-hidden="true">·</span> : null}
          <span className={index === segments.length - 1 ? "truncate text-foreground" : "truncate"}>{segment}</span>
        </span>
      ))}
      {reply?.speed ? <span className="inline-flex shrink-0 items-center gap-2">
        {segments.length ? <span aria-hidden="true">·</span> : null}
        <span title={reply.speedTitle}>{reply.speed}</span>
      </span> : null}
    </div>
  );
}
