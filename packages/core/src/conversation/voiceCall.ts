import { z } from "zod";

const base = z.object({ callId: z.string().uuid(), conversationId: z.string().min(1).max(128) });
/** Ephemeral microphone input only; never durable/outboxed or replayed after reconnect. */
export const voiceCallRequestSchema = z.discriminatedUnion("action", [
  base.extend({ action: z.literal("start"), nativeAudio: z.literal(true).optional(), model: z.enum(["pocket", "omnivoice"]) }).strict(),
  base.extend({ action: z.literal("stop") }).strict(),
  base.extend({ action: z.literal("mute"), enabled: z.boolean() }).strict(),
  // `text`: the clause now playing. `heard`: how much of an interrupted reply was played.
  base.extend({ action: z.literal("playback"), enabled: z.boolean(), text: z.string().max(8000).optional(), heard: z.string().max(8000).optional() }).strict(),
  base.extend({ action: z.literal("audio"), sequence: z.number().int().nonnegative(), pcm: z.string().min(4).max(22000).regex(/^[A-Za-z0-9+/]+={0,2}$/) }).strict(),
]);
/** What the client's speaker should do while the caller may be talking over a reply. */
export const callFloorSchema = z.enum(["play", "duck", "pause", "stop"]);
export type CallFloor = z.infer<typeof callFloorSchema>;
export const voiceCallStateSchema = z.object({
  active: z.boolean(), pending: z.boolean(), status: z.string().max(256),
  muted: z.boolean().optional(), speaker: z.boolean().optional(), startedAt: z.number().optional(),
  floor: callFloorSchema.optional(),
}).strict();
export type VoiceCallRequest = z.infer<typeof voiceCallRequestSchema>;
export type VoiceCallState = z.infer<typeof voiceCallStateSchema>;
