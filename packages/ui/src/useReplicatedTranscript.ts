import { useEffect, useState } from "react";
import type { ReplicatedTranscript } from "@assistant/core/conversation";

export interface ReplicatedTranscriptSource {
  transcript(conversationId: string): Promise<ReplicatedTranscript | null>;
  subscribe(listener: () => void): () => void;
}

/**
 * The materialized replicated projection of one conversation, re-read after
 * each durable replica change. Null while replication is off or the
 * conversation has no replica yet, so callers fall back to legacy messages.
 */
export function useReplicatedTranscript(source: ReplicatedTranscriptSource | undefined, conversationId: string | undefined) {
  const [transcript, setTranscript] = useState<ReplicatedTranscript | null>(null);
  useEffect(() => {
    setTranscript(null);
    if (!source || !conversationId) return;
    let current = true;
    let reading = Promise.resolve();
    const read = () => {
      reading = reading.then(() => source.transcript(conversationId)).then(
        next => { if (current) setTranscript(next); },
        () => { if (current) setTranscript(null); },
      );
    };
    read();
    const unsubscribe = source.subscribe(read);
    return () => { current = false; unsubscribe(); };
  }, [source, conversationId]);
  return transcript;
}
