import { z } from "zod";
import type { ChannelDescriptor } from "openrtc/runtime";
import { signText, verifyText, type DeviceSigningIdentity } from "../conversation/deviceIdentity.js";
import { canonicalJson } from "../conversation/workspaceProtocol.js";

/** One question and one answer about files, between enrolled devices of one account. */
export const FILES_CHANNEL_ID = "assistant_files";
export const FILES_MAX_MESSAGE_BYTES = 256 * 1024;

const shared = { ownership: "shared", peerModel: "device-first", routing: "stream-envelope", readiness: "settled-peer",
  promotionPolicy: "eligible", signalingPolicy: "hosted" } as const;
export const FILES_CHANNEL_DESCRIPTOR: ChannelDescriptor = { id: FILES_CHANNEL_ID, kind: "files", ...shared, description: "File requests between enrolled devices" };
export const FILE_BYTES_CHANNEL_DESCRIPTOR: ChannelDescriptor = { id: "assistant_file_bytes", kind: "file", ...shared, description: "Files the person asked for" };

const id = z.string().min(1).max(200);

export const fileRequestSchema = z.discriminatedUnion("do", [
  z.object({ do: z.literal("find"), request: z.string().min(1).max(500), limit: z.number().int().min(1).max(20) }).strict(),
  z.object({ do: z.literal("preview"), id, request: z.string().max(500) }).strict(),
  /** What a change would do, file by file. Nothing happens yet. */
  z.object({ do: z.literal("plan"), change: z.record(z.string().max(40), z.unknown()) }).strict(),
  /** Carries out a plan the person approved on the asking device. */
  z.object({ do: z.literal("change"), plan: id }).strict(),
  /** The name, size and SHA-256 of a file, before it is sent. */
  z.object({ do: z.literal("offer"), id }).strict(),
  z.object({ do: z.literal("send"), id, transferId: id }).strict(),
  /** Fetches a file from another of the person's computers. */
  z.object({ do: z.literal("take"), from: id, id }).strict(),
]);
export type FileRequest = z.infer<typeof fileRequestSchema>;

const signedRequestSchema = z.object({
  type: z.literal("files.request"), version: z.literal(1), requestId: z.uuid(), sender: id, target: id,
  request: fileRequestSchema, signature: z.string().min(1).max(200),
}).strict();
const answerSchema = z.object({
  type: z.literal("files.answer"), version: z.literal(1), requestId: z.uuid(),
  result: z.unknown().optional(), error: z.string().max(1000).optional(),
}).strict();
export const filesMessageSchema = z.discriminatedUnion("type", [signedRequestSchema, answerSchema]);
export type SignedFileRequest = z.infer<typeof signedRequestSchema>;
export type FileAnswer = z.infer<typeof answerSchema>;

export const fileOfferSchema = z.object({ name: z.string().min(1).max(1000), size: z.number().int().min(0), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export type FileOffer = z.infer<typeof fileOfferSchema>;

const signed = ({ signature: _signature, ...rest }: SignedFileRequest) => canonicalJson(rest);

/** Signed with the key the other device saved when the two enrolled, so no other device can ask in its name. */
export async function signFileRequest(identity: DeviceSigningIdentity, target: string, request: FileRequest): Promise<SignedFileRequest> {
  const unsigned: SignedFileRequest = { type: "files.request", version: 1, requestId: crypto.randomUUID(), sender: identity.deviceId, target,
    request: fileRequestSchema.parse(request), signature: "" };
  return { ...unsigned, signature: await signText(identity.privateKey, signed(unsigned)) };
}

export const verifyFileRequest = (message: SignedFileRequest, publicKey: JsonWebKey): Promise<boolean> =>
  verifyText(publicKey, signed(message), message.signature);
