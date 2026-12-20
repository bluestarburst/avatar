import { describe, expect, it, vi } from "vitest";
import { MobileResultReports, type ResultReportContext } from "../src/resultReports.js";
import { resultReportBindingFromHeader, resultReportTransferMetadata, validateResultReportBytes } from "@assistant/core/conversation";

async function fixture() {
  const bytes = new TextEncoder().encode("# Findings\n\nVerified evidence.\n");
  const assetId = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (byte) => byte.toString(16).padStart(2, "0")).join("");
  const report = { assetId, byteLength: bytes.length, title: "findings.md" };
  const context: ResultReportContext = { accountId: "account", hostDeviceId: "host", hostEpoch: "epoch",
    request: { conversationId: "chat", messageId: "message", partId: "completion-report", report } };
  return { bytes, report, context };
}

describe("received report authorization and content", () => {
  it("rejects unsolicited bindings, duplicate sinks, tampered bytes and retired context", async () => {
    const { bytes, report, context } = await fixture();
    let current: ResultReportContext | undefined = context;
    let reports!: MobileResultReports;
    reports = new MobileResultReports(() => current, async (request) => {
      const binding = { ...request, hostEpoch: context.hostEpoch };
      await expect(reports.createSink(binding, "other-host")).rejects.toThrow("Unsolicited");
      await expect(reports.createSink({ ...binding, partId: "foreign-part" }, "host")).rejects.toThrow("Unsolicited");
      await expect(reports.createSink({ ...binding, hostEpoch: "old" }, "host")).rejects.toThrow("Unsolicited");
      const attempts = await Promise.allSettled([reports.createSink(binding, "host"), reports.createSink(binding, "host")]);
      expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
      const accepted = attempts.find((attempt) => attempt.status === "fulfilled")!;
      if (accepted.status !== "fulfilled") throw new Error("No sink was admitted");
      const sink = accepted.value;
      await expect(sink.write(new Uint8Array(report.byteLength + 1))).rejects.toThrow("chunk");
      await sink.write(new Uint8Array(bytes.length).fill(65));
      await expect(sink.close()).rejects.toThrow("integrity");
      expect(await sink.verifySha256!(report.assetId)).toBe(false);
      current = { ...context, request: { ...context.request, partId: "another-part" } };
      await expect(sink.close()).rejects.toThrow("retired");
    });
    await expect(reports.load(report)).rejects.toThrow("retired");
    reports.close();
    current = context;
    const premature = new MobileResultReports(() => current, async () => undefined);
    await expect(premature.load(report)).rejects.toThrow("without a verified");
  });

  it("accepts only bounded UTF-8 Markdown with exact digest, title and transfer metadata", async () => {
    const { report, context, bytes } = await fixture();
    const binding = { ...context.request, requestId: "request-1", hostEpoch: context.hostEpoch };
    const header = { version: 1 as const, transferId: binding.requestId, name: report.assetId,
      size: report.byteLength, sha256: report.assetId, mimeType: "text/markdown", metadata: resultReportTransferMetadata(binding) };
    expect(resultReportBindingFromHeader(header)).toEqual(binding);
    for (const changed of [{ name: "../private.md" }, { offset: 1 }, { mimeType: "text/html" }, { size: 1024 * 1024 + 1 },
      { metadata: { ...header.metadata, title: "../private.md" } }, { metadata: { ...header.metadata, sourcePath: "/private/file" } }]) {
      expect(() => resultReportBindingFromHeader({ ...header, ...changed })).toThrow();
    }
    await validateResultReportBytes(report, bytes);
    await expect(validateResultReportBytes({ ...report, assetId: "a".repeat(64) }, bytes)).rejects.toThrow("integrity");
    await expect(validateResultReportBytes({ ...report, byteLength: 1 }, bytes)).rejects.toThrow("length");
    for (const bytes of [new Uint8Array([255]), new Uint8Array([0, 65]), new TextEncoder().encode("  ")]) {
      const assetId = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
        (byte) => byte.toString(16).padStart(2, "0")).join("");
      await expect(validateResultReportBytes({ ...report, byteLength: bytes.length, assetId }, bytes)).rejects.toThrow();
    }
  });
});
