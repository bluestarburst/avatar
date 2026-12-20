/**
 * Avatar profile ids that are retired and never come back.
 *
 * A retired id is gone from every layer: the conversation store purges its threads and
 * task threads, sync neither advertises, serves nor accepts them, its template is never
 * projected and nothing writes into it again. `retiredAtSchema` is the conversation
 * store version that first purged it, so an older binary refuses the database.
 *
 * The same list lives in `crates/conversation-store/src/profile_lifecycle.rs` and
 * `apps/desktop/src-tauri/src/hermes_companion.py`; a contract test keeps them equal.
 * ARCHITECTURE.md describes how to retire or rename a profile.
 */
export interface RetiredProfile {
  readonly id: string;
  readonly replacedBy: string;
  readonly retiredAtSchema: number;
}

export const RETIRED_PROFILES: readonly RetiredProfile[] = Object.freeze([
  Object.freeze({ id: "assistant-teto", replacedBy: "assistant-companion", retiredAtSchema: 22 }),
]);

export function isRetiredProfile(id: string): boolean {
  return RETIRED_PROFILES.some(profile => profile.id === id);
}

/** The profile's own conversation or a task thread under it, at any depth. */
export function isRetiredConversation(conversationId: string): boolean {
  return isRetiredProfile(conversationId.split(":task:")[0] ?? conversationId);
}

export function isRetiredStream(streamId: string): boolean {
  return streamId.startsWith("thread:") && isRetiredConversation(streamId.slice("thread:".length));
}
