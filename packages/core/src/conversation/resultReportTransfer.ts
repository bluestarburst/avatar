import { z } from "zod";
import type { ChannelDescriptor } from "openrtc/runtime";
import type { FileTransferHeader } from "openrtc-file-transfer";
import { parseAssistantTransferMetadata } from "./transferMetadata.js";
import { markdownReportRequestSchema, markdownReportSchema, type MarkdownReport } from "./workspaceProtocol.js";

export const RESULT_REPORT_CHANNEL_DESCRIPTOR: ChannelDescriptor = {
  id: "assistant_result_report", kind: "file", ownership: "shared", peerModel: "device-first",
  routing: "stream-envelope", readiness: "settled-peer", promotionPolicy: "eligible",
  signalingPolicy: "hosted", description: "Authorized Assistant Markdown reports",
};

export const resultReportTransferBindingSchema = markdownReportRequestSchema.extend({
  hostEpoch: z.string().min(1).max(128),
}).strict();
export type ResultReportTransferBinding = z.infer<typeof resultReportTransferBindingSchema>;

export function resultReportTransferMetadata(binding: ResultReportTransferBinding): Record<string, string> {
  const { report, ...metadata } = resultReportTransferBindingSchema.parse(binding);
  return { ...metadata, title: report.title };
}

export function resultReportBindingFromHeader(header: FileTransferHeader): ResultReportTransferBinding {
  const { title, ...metadata } = parseAssistantTransferMetadata(z.object({ requestId: z.string(), conversationId: z.string(), messageId: z.string(),
    partId: z.string(), hostEpoch: z.string(), title: z.string() }).strict(), header.metadata);
  const binding = resultReportTransferBindingSchema.parse({ ...metadata,
    report: { title, assetId: header.sha256, byteLength: header.size } });
  if (header.name !== binding.report.assetId || header.transferId !== binding.requestId
    || header.mimeType !== "text/markdown" || (header.offset ?? 0) !== 0) {
    throw new Error("Report transfer does not match its request.");
  }
  return binding;
}

/** Markdown is delivered as a file, never rendered as executable HTML or treated as a path. */
export async function validateResultReportBytes(input: MarkdownReport, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  const report = markdownReportSchema.parse(input);
  if (bytes.byteLength !== report.byteLength) throw new Error("Report length does not match its reference.");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (!text.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(text)) {
    throw new Error("Report contains unsupported content.");
  }
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (hash !== report.assetId) throw new Error("Report integrity check failed.");
}

export async function resultReportFile(binding: ResultReportTransferBinding, bytes: Uint8Array<ArrayBuffer>): Promise<File> {
  const { report } = resultReportTransferBindingSchema.parse(binding);
  await validateResultReportBytes(report, bytes);
  return new File([bytes], report.assetId, { type: "text/markdown" });
}
