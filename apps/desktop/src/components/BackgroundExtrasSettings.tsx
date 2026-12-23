import { useCallback, useEffect, useState } from "react";
import type { NativeReplicationStore, ProfileBackgroundPurpose } from "@assistant/core/conversation";
import { SettingsSection, StatusText, ToggleField } from "../design/index.js";
import { backgroundExtras, setBackgroundExtra } from "../settings/defaultProfileTemplates.js";
import { PersonalityReview } from "../settings/PersonalityReview.js";

const EXTRAS: readonly { purpose: ProfileBackgroundPurpose; label: string; description: string }[] = [
  { purpose: "personality", label: "Let Avatar develop a personality",
    description: "While you are away, Avatar looks back over your chats and picks up a mood and a style that suits you. Lasting changes wait for your OK." },
  { purpose: "curiosity", label: "Let Avatar explore on its own",
    description: "While you are away, Avatar reads about topics you both like and may tell you what it found. It only reads." },
];

/** Opt-in extras that use the AI model in the background. Off until the person turns them on. */
export function BackgroundExtrasSettings({ replica, subscribeReplica, deviceName, replicaChanged }: {
  replica: Pick<NativeReplicationStore, "profileTemplates" | "putProfileTemplate" | "localDeviceId">;
  subscribeReplica(listener: () => void): () => void;
  deviceName(deviceId: string): string;
  replicaChanged(): void | Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [on, setOn] = useState<ReturnType<typeof backgroundExtras>>();
  const reload = useCallback(async () => {
    const rows = await replica.profileTemplates();
    setOn(backgroundExtras(rows.flatMap(row => row.kind === "profile_template_put" ? [row.template] : [])));
  }, [replica]);
  useEffect(() => {
    const refresh = () => void reload().catch(() => setError("These settings could not be read."));
    refresh();
    return subscribeReplica(refresh);
  }, [reload, subscribeReplica]);
  async function change(purpose: ProfileBackgroundPurpose, enabled: boolean) {
    setBusy(true); setError("");
    try {
      await setBackgroundExtra(replica, purpose, enabled);
      await reload();
      await replicaChanged();
    } catch (failure) { setError(failure instanceof Error ? failure.message : "This setting could not be saved."); }
    finally { setBusy(false); }
  }
  return <SettingsSection title="Personality and curiosity"
    description="Optional. These use your AI model while you are not using the computer, and stop when you come back.">
    {EXTRAS.map(({ purpose, label, description }) => {
      const owner = on?.[purpose];
      return <ToggleField key={purpose} label={label} selected={Boolean(owner)} disabled={busy || !on}
        description={owner && owner !== replica.localDeviceId ? `${description} Runs on ${deviceName(owner)}.` : description}
        onChange={enabled => void change(purpose, enabled)} />;
    })}
    {error ? <StatusText role="alert" tone="error">{error}</StatusText> : null}
    {on && Object.values(on).includes(replica.localDeviceId) ? <PersonalityReview /> : null}
  </SettingsSection>;
}
