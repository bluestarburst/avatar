import { useEffect, useMemo, useState } from "react";
import { DEFAULT_AGENT_ID, type NativeReplicationStore, type ProfileTemplate } from "@assistant/core/conversation";
import { ProfilesPanel, SettingsSection, type ProfileDetail, type ProfileHost, type ProfileSummary } from "@assistant/ui";
import { newProfileId } from "./profileIds.js";
import type { MobileHistoryReplication } from "../replicatedHistory/mobileHistoryReplication.js";

type TemplateRow = Awaited<ReturnType<NativeReplicationStore["profileTemplates"]>>[number];
type ConfigRow = Awaited<ReturnType<NativeReplicationStore["modelConfigs"]>>[number];

export interface ProfilesSettingsProps {
  replica?: MobileHistoryReplication;
  /** Connected computers that can run agents. */
  computers: readonly { id: string; name: string }[];
}

/**
 * Profile templates on the account. Every row is a template in this device's
 * replica, so the list, edits and deletes work while every computer is offline.
 * Only the built-in Conversation profile is protected from deletion.
 */
export function ProfilesSettings({ replica, computers }: ProfilesSettingsProps) {
  const [templates, setTemplates] = useState<TemplateRow[]>([]);
  const [configs, setConfigs] = useState<ConfigRow[]>([]);
  useEffect(() => {
    if (!replica) return;
    let active = true;
    const reload = () => {
      void replica.store.profileTemplates().then(rows => { if (active) setTemplates(rows); });
      if (typeof replica.store.modelConfigs === "function") {
        void replica.store.modelConfigs().then(rows => { if (active) setConfigs(rows); });
      }
    };
    reload();
    const unsubscribe = replica.subscribe(reload);
    return () => { active = false; unsubscribe(); };
  }, [replica]);
  const hosts = useMemo<ProfileHost[]>(() => computers.map(computer => ({ id: computer.id, name: computer.name, online: true })), [computers]);
  const modelConfigs = useMemo(() => configs.flatMap(row => row.kind === "model_config_put" ? [{ id: row.configId, name: row.name }] : []), [configs]);
  const current = (agentId: string): ProfileTemplate | undefined => {
    const row = templates.find(item => item.kind === "profile_template_put" && item.template.templateId === agentId);
    return row?.kind === "profile_template_put" ? row.template : undefined;
  };
  const profiles: ProfileSummary[] = templates.flatMap(row => {
    if (row.kind !== "profile_template_put") return [];
    const { template } = row;
    return [{
      id: template.templateId, displayName: template.displayName, description: template.description,
      hostId: template.spawnDeviceIds[0] ?? "",
      hostName: template.spawnDeviceIds.length
        ? template.spawnDeviceIds.map(id => hosts.find(host => host.id === id)?.name ?? id).join(", ")
        : "Any computer",
      configName: modelConfigs.find(config => config.id === (template.modelConfigId || "default"))?.name,
      protected: template.templateId === DEFAULT_AGENT_ID,
      background: template.background !== undefined,
    }];
  }).sort((left, right) => Number(right.id === DEFAULT_AGENT_ID) - Number(left.id === DEFAULT_AGENT_ID) || left.displayName.localeCompare(right.displayName));
  const detailOf = (template: ProfileTemplate): ProfileDetail => ({
    displayName: template.displayName, description: template.description, instructions: template.instructions,
    spawnDeviceIds: template.spawnDeviceIds, modelConfigId: template.modelConfigId, revision: JSON.stringify(template),
    showThinking: template.showThinking, avatarReplyLength: template.avatarReplyLength,
    maxVramGb: template.maxVramGb ?? null,
    background: template.background,
    note: template.startingTemplate ? "A computer fills empty fields from the starting template when it sets up this profile." : undefined,
  });
  const write = async (next: ProfileTemplate) => {
    if (!replica) throw new Error("Profiles are not ready on this phone yet.");
    await replica.store.putProfileTemplate(next);
    setTemplates(await replica.store.profileTemplates());
    await replica.replication.localCommitted();
  };

  if (!replica) {
    return <SettingsSection title="Profiles" aria-label="Profiles" description="Profiles appear here once this phone has synced with your account." />;
  }
  return <ProfilesPanel
    profiles={profiles}
    hosts={hosts}
    configs={modelConfigs.some(config => config.id === "performance") ? modelConfigs : [
      ...modelConfigs, { id: "performance", name: "Performance (not configured)" },
    ]}
    loadProfile={async profile => {
      const template = current(profile.id);
      if (!template) throw new Error("That profile is no longer available.");
      return detailOf(template);
    }}
    saveProfile={async (profile, changes, revision) => {
      const value = current(profile.id);
      if (!value) throw new Error("That profile is no longer available.");
      if (JSON.stringify(value) !== revision) throw new Error("This profile changed on another device. Reopen it to continue.");
      const next = { ...value, ...changes };
      await write(next);
      return detailOf(next);
    }}
    deleteProfile={async (profile, revision) => {
      const value = current(profile.id);
      if (!value || value.templateId === DEFAULT_AGENT_ID || JSON.stringify(value) !== revision) throw new Error("This profile cannot be deleted.");
      if (!replica) throw new Error("Profiles are not ready on this phone yet.");
      await replica.store.removeProfileTemplate(profile.id);
      setTemplates(await replica.store.profileTemplates());
      await replica.replication.localCommitted();
    }}
    createProfile={async input => {
      const startingTemplate = input.template === "research" || input.template === "coding" || input.template === "vision" ? input.template : "general";
      await write({
        templateId: newProfileId(input.displayName), displayName: input.displayName, description: "", instructions: "", protected: false,
        spawnDeviceIds: input.hostIds, modelConfigId: input.configId || "performance", startingTemplate,
      });
    }}
  />;
}
