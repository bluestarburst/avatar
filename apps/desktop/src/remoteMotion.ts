import type { ConversationWorkspacePayload } from "@assistant/core/conversation";

type StreamDelta = Extract<ConversationWorkspacePayload, { kind: "stream_delta" }>;

/** The first words of the `avatar_motion` tool's answer (`hermes_companion.py`). */
const PLAYED = /^Playing "([a-z0-9][a-z0-9-]{0,39})" for (\d+(?:\.\d+)?) seconds\./;

/**
 * The tool moves the character on the computer that ran the turn. A desktop
 * watching that reply live shows the same motion, so the person sees it on the
 * computer they asked from. Returns each motion once.
 */
export function createRemoteMotions(): (delta: StreamDelta) => { name: string; seconds: number } | undefined {
  const seen = new Set<string>();
  return ({ part }) => {
    if (part?.kind !== "tool" || part.toolId !== "avatar_motion" || part.toolStatus !== "succeeded" || seen.has(part.toolCallId)) return undefined;
    const played = PLAYED.exec(part.resultText ?? "");
    if (!played) return undefined;
    seen.add(part.toolCallId);
    if (seen.size > 64) seen.delete(seen.values().next().value!);
    return { name: played[1]!, seconds: Number(played[2]) };
  };
}
