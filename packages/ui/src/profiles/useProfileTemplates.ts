import { useEffect, useState } from "react";
import type { NativeReplicationStore, ProfileTemplate } from "@assistant/core/conversation";

interface ProfileReplica {
  store: Pick<NativeReplicationStore, "profileTemplates">;
  subscribe(listener: () => void): () => void;
}

export function useProfileTemplates(replica: ProfileReplica | undefined): ReadonlyMap<string, ProfileTemplate> {
  const [snapshot, setSnapshot] = useState<{ source: ProfileReplica; templates: ReadonlyMap<string, ProfileTemplate> }>();
  useEffect(() => {
    if (!replica) return;
    let sequence = 0;
    const reload = () => {
      const reading = ++sequence;
      void replica.store.profileTemplates().then(rows => {
        if (reading !== sequence) return;
        const templates = new Map(rows.flatMap(row => row.kind === "profile_template_put"
          ? [[row.template.templateId, row.template] as const] : []));
        setSnapshot({ source: replica, templates });
      }, () => undefined);
    };
    const unsubscribe = replica.subscribe(reload);
    reload();
    return () => { sequence++; unsubscribe(); };
  }, [replica]);
  return snapshot && snapshot.source === replica ? snapshot.templates : EMPTY_TEMPLATES;
}

const EMPTY_TEMPLATES: ReadonlyMap<string, ProfileTemplate> = new Map();
