import { z } from "zod";
import type { ChannelDescriptor } from "openrtc/runtime";
import type { FileTransferHeader } from "openrtc-file-transfer";
import { parseAssistantTransferMetadata } from "./transferMetadata.js";
import { toolResultImageRequestSchema, type ToolResultImage } from "./workspaceProtocol.js";

export const RESULT_IMAGE_CHANNEL_DESCRIPTOR: ChannelDescriptor = {
  id: "assistant_result_image", kind: "file", ownership: "shared", peerModel: "device-first",
  routing: "stream-envelope", readiness: "settled-peer", promotionPolicy: "eligible",
  signalingPolicy: "hosted", description: "Authorized saved Assistant tool images",
};

export const resultImageTransferBindingSchema = toolResultImageRequestSchema.extend({
  hostEpoch: z.string().min(1).max(128),
}).strict();
export type ResultImageTransferBinding = z.infer<typeof resultImageTransferBindingSchema>;

/** Only exact expected metadata becomes a product result; filenames never become paths. */
export function resultImageBindingFromHeader(header: FileTransferHeader): ResultImageTransferBinding {
  const metadata = parseAssistantTransferMetadata(z.object({ requestId: z.string(), conversationId: z.string(), messageId: z.string(),
    toolCallId: z.string(), hostEpoch: z.string() }).strict(), header.metadata);
  const binding = resultImageTransferBindingSchema.parse({ ...metadata,
    image: { assetId: header.sha256, mimeType: header.mimeType, byteLength: header.size } });
  if (header.name !== binding.image.assetId || header.transferId !== binding.requestId || (header.offset ?? 0) !== 0) {
    throw new Error("Saved image transfer does not match its request.");
  }
  return binding;
}

export function resultImageTransferMetadata(binding: ResultImageTransferBinding): Record<string, string> {
  const { image: _image, ...metadata } = resultImageTransferBindingSchema.parse(binding);
  return metadata;
}

export async function resultImageFile(binding: ResultImageTransferBinding, dataUrl: string): Promise<File> {
  const { image } = resultImageTransferBindingSchema.parse(binding);
  const prefix = `data:${image.mimeType};base64,`;
  if (!dataUrl.startsWith(prefix) || dataUrl.length > 11_200_000) throw new Error("Invalid saved image bytes.");
  const encoded = dataUrl.slice(prefix.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)) throw new Error("Invalid saved image bytes.");
  const binary = atob(encoded);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (bytes.byteLength !== image.byteLength) throw new Error("Saved image length does not match its reference.");
  await validateResultImageBytes(image, bytes);
  return new File([bytes], image.assetId, { type: image.mimeType });
}

export async function validateResultImageBytes(image: ToolResultImage, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  if (bytes.byteLength !== image.byteLength || bytes.byteLength > 8 * 1024 * 1024) throw new Error("Invalid saved image size.");
  const magic = Array.from(bytes.subarray(0, 12));
  const detected = magic.slice(0, 8).join(",") === "137,80,78,71,13,10,26,10" ? "image/png"
    : magic.slice(0, 3).join(",") === "255,216,255" ? "image/jpeg"
    : magic.slice(0, 4).join(",") === "82,73,70,70" && magic.slice(8, 12).join(",") === "87,69,66,80" ? "image/webp" : undefined;
  if (detected !== image.mimeType) throw new Error("Saved image format does not match its reference.");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (hash !== image.assetId) throw new Error("Saved image integrity check failed.");
}

export type { ReceiveSink } from "openrtc-file-transfer";
