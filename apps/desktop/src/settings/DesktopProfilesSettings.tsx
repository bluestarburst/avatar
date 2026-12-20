import { useEffect, useMemo, useState } from "react";
import type { HarnessDescriptor } from "@assistant/core/harness-fleet";
import { DEFAULT_AGENT_ID, deviceMaySpawn, type NativeReplicationStore, type ProfileTemplate } from "@assistant/core/conversation";
import { ProfileConflictError, ProfilesPanel, SettingsSection, type ProfileDetail, type ProfileSummary } from "@assistant/ui";
import { newProfileId, type ProfileOps } from "./profilesClient.js";
import { projectDesktopHosts, type AccountRosterDevice, type RosterDevice } from "./profileRoster.js";
import type { DeviceView } from "./deviceSettingsSnapshot.js";
import { memoryProfile, refuseMemoryOverflow, type MemoryProfile } from "./deviceMemoryPlan.js";

type TemplateRow = Awaited<ReturnType<NativeReplicationStore["profileTemplates"]>>[number];
type ConfigRow = Awaited<ReturnType<NativeReplicationStore["modelConfigs"]>>[number];

export interface DesktopProfilesSettingsProps {
  /** Hermes is installed and ready on this computer; this computer’s model choice needs it. */
  ready: boolean;
  /** The synced fleet projection, including the models on the selected computer. */
  harnesses: Readonly<Record<string, HarnessDescriptor>>;
  devices: readonly RosterDevice[];
  localDeviceId?: string;
  /** Operations against the desktop that owns this profile. */
  localOps(): Promise<ProfileOps>;
  remoteModelOps(hostId: string, profileId: string): Promise<Pick<ProfileOps, "read" | "modelStatus" | "configureModel">>;
  replica: NativeReplicationStore;
  subscribeReplica(listener: () => void): () => void;
  /** Called after a local write so peers hear about it. */
  replicaChanged(): Promise<void>;
  deviceViews?: () => ReadonlyMap<string, DeviceView>;
  prepareDevices?: () => Promise<void>;
}

/**
 * Profile templates on the account. Every row is a template in the replica, so
 * the list, edits and deletes work while any computer is offline. Only the
 * built-in Conversation profile is protected from deletion.
 */
export function DesktopProfilesSettings({ devices, localDeviceId, replica, subscribeReplica, replicaChanged, deviceViews, prepareDevices }: DesktopProfilesSettingsProps) {
  const [templates, setTemplates] = useState<TemplateRow[]>([]);
  const [configRows, setConfigRows] = useState<ConfigRow[]>([]);
  const [account, setAccount] = useState<AccountRosterDevice[]>([]);
  const [loadError, setLoadError] = useState("");
  useEffect(() => {
    let active = true;
    const reload = () => {
      void replica.profileTemplates().then(rows => {
        if (active) { setTemplates(rows); setLoadError(""); }
      }, error => { if (active) setLoadError(String(error)); });
      void replica.modelConfigs().then(rows => { if (active) setConfigRows(rows); }, () => undefined);
      void replica.accountDevices().then(rows => { if (active) setAccount(rows); }, () => undefined);
    };
    reload();
    const unsubscribe = subscribeReplica(reload);
    return () => { active = false; unsubscribe(); };
  }, [replica, subscribeReplica]);
  const hosts = useMemo(() => projectDesktopHosts(devices, localDeviceId, account), [devices, localDeviceId, account]);
  const hostName = (hostId: string) => hosts.find(host => host.id === hostId)?.name ?? "Selected computer";
  const spawnLabel = (ids: readonly string[]) => ids.length ? ids.map(hostName).join(", ") : "Any computer";
  const configList = configRows.flatMap(row => row.kind === "model_config_put" ? [{ id: row.configId, name: row.name, entries: row.entries }] : []);
  const current = (agentId: string): ProfileTemplate | undefined => {
    const row = templates.find(item => item.kind === "profile_template_put" && item.template.templateId === agentId);
    return row?.kind === "profile_template_put" ? row.template : undefined;
  };
  // The Assistant is the default agent, listed first.
  const profiles: ProfileSummary[] = templates.flatMap(row => {
    if (row.kind !== "profile_template_put") return [];
    const { template } = row;
    return [{
      id: template.templateId, displayName: template.displayName, description: template.description,
      hostId: template.spawnDeviceIds[0] ?? "",
      hostName: spawnLabel(template.spawnDeviceIds),
      protected: template.templateId === DEFAULT_AGENT_ID,
      background: template.background !== undefined,
      configName: configList.find(config => config.id === template.modelConfigId)?.name ??
        (template.modelConfigId === "default" ? "Default" : `${template.modelConfigId === "performance" ? "Performance" : template.modelConfigId} (not configured)`),
    }];
  }).sort((left, right) => Number(right.id === DEFAULT_AGENT_ID) - Number(left.id === DEFAULT_AGENT_ID) || left.displayName.localeCompare(right.displayName));

  async function reloadTemplates(): Promise<void> { setTemplates(await replica.profileTemplates()); }
  async function guard(next: ProfileTemplate): Promise<void> {
    if (!deviceViews) return;
    await prepareDevices?.();
    const rows = await replica.profileTemplates();
    const profiles: MemoryProfile[] = rows.flatMap((row) => row.kind === "profile_template_put" && row.template.templateId !== next.templateId
      ? [memoryProfile(row.template)] : []);
    profiles.push(memoryProfile(next));
    const message = await refuseMemoryOverflow({ replica, views: deviceViews(), profiles });
    if (message) throw new Error(message);
  }
  const detailOf = (template: ProfileTemplate): ProfileDetail => ({
    displayName: template.displayName, description: template.description, instructions: template.instructions,
    spawnDeviceIds: template.spawnDeviceIds, modelConfigId: template.modelConfigId,
    showThinking: template.showThinking, avatarReplyLength: template.avatarReplyLength,
    maxVramGb: template.maxVramGb ?? null,
    background: template.background,
    revision: JSON.stringify(template),
    note: template.startingTemplate ? "The host fills empty fields from the starting template when it sets up this profile." : undefined,
  });

  if (loadError) return <SettingsSection title="Profiles" aria-label="Profiles" description={loadError} />;
  return <ProfilesPanel
    profiles={profiles}
    hosts={hosts}
    configs={configList.some(config => config.id === "performance") ? configList : [
      ...configList, { id: "performance", name: "Performance (not configured)", entries: [] },
    ]}
    maySpawn={(deviceId, configId) => deviceMaySpawn({
      entries: configList.find(config => config.id === configId)?.entries,
      deviceId, localFits: deviceId === localDeviceId ? true : undefined,
    })}
    status="ready"
    loadProfile={async profile => {
      const template = current(profile.id);
      if (!template) throw new Error("That profile is no longer available.");
      return detailOf(template);
    }}
    saveProfile={async (profile, changes, revision) => {
      const value = current(profile.id);
      if (!value) throw new Error("That profile is no longer available.");
      const previous = JSON.parse(revision) as ProfileTemplate;
      if (JSON.stringify(value) !== JSON.stringify(previous)) throw new ProfileConflictError();
      let next = value;
      if (Object.keys(changes).length) {
        next = { ...value, ...changes };
        await guard(next);
        await replica.putProfileTemplate(next);
        await reloadTemplates();
      }
      await replicaChanged();
      return detailOf(next);
    }}
    deleteProfile={async (profile, revision) => {
      const value = current(profile.id);
      if (!value || value.templateId === DEFAULT_AGENT_ID) throw new Error("This profile cannot be deleted.");
      const previous = JSON.parse(revision) as ProfileTemplate;
      if (JSON.stringify(value) !== JSON.stringify(previous)) throw new ProfileConflictError();
      await replica.removeProfileTemplate(profile.id);
      await reloadTemplates();
      await replicaChanged();
    }}
    createProfile={async input => {
      const templateId = newProfileId(input.displayName);
      const startingTemplate = input.template === "research" || input.template === "coding" || input.template === "vision" ? input.template : "general";
      const created: ProfileTemplate = {
        templateId, displayName: input.displayName, description: "", instructions: "", protected: false,
        spawnDeviceIds: input.hostIds, modelConfigId: input.configId || "performance", startingTemplate,
      };
      await guard(created);
      await replica.putProfileTemplate(created);
      await reloadTemplates();
      await replicaChanged();
    }}
  />;
}
