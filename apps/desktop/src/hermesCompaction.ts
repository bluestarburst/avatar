import type { HarnessEvent } from "@assistant/adapters/browser";

export type HermesCompactionPayload =
  Extract<HarnessEvent, { kind: "compaction" }>["payload"];

/**
 * Normalize Hermes 0.19 ACP compression provenance.
 *
 * Hermes keeps the public ACP session id stable while rotating its internal
 * session head. The structured `_meta.hermes.sessionProvenance` update is the
 * sole compaction signal; status text and token-count heuristics are ignored.
 */
export function normalizeHermesCompaction(
  payload: unknown,
): HermesCompactionPayload | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const update = payload as Record<string, unknown>;
  const rawMeta = update._meta ?? update.meta;
  if (!rawMeta || typeof rawMeta !== "object") return undefined;
  const hermes = (rawMeta as Record<string, unknown>).hermes;
  if (!hermes || typeof hermes !== "object") return undefined;
  const provenance = (hermes as Record<string, unknown>).sessionProvenance;
  if (!provenance || typeof provenance !== "object") return undefined;
  const record = provenance as Record<string, unknown>;
  if (record.reason !== "compression") return undefined;
  const continuationSessionId = typeof record.currentHermesSessionId === "string"
    ? record.currentHermesSessionId
    : undefined;
  if (!continuationSessionId) return undefined;
  return {
    continuationSessionId,
    metadata: {
      acpSessionId: typeof record.acpSessionId === "string" ? record.acpSessionId : null,
      previousHermesSessionId: typeof record.previousHermesSessionId === "string"
        ? record.previousHermesSessionId
        : null,
      currentHermesSessionId: continuationSessionId,
      rootHermesSessionId: typeof record.rootHermesSessionId === "string"
        ? record.rootHermesSessionId
        : null,
      compressionDepth: typeof record.compressionDepth === "number"
        ? record.compressionDepth
        : null,
    },
  };
}
