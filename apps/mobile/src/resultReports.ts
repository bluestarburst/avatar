import { invoke, isTauri } from "@tauri-apps/api/core";
import { conversationWorkspaceValueDigest, validateResultReportBytes, resultReportTransferBindingSchema,
  type MarkdownReport, type MarkdownReportRequest, type ResultReportTransferBinding, type ReceiveSink } from "@assistant/core/conversation";

export interface ResultReportContext {
  accountId: string;
  hostDeviceId: string;
  hostEpoch: string;
  request: Omit<MarkdownReportRequest, "requestId">;
}
type Pending = { context: ResultReportContext; binding: ResultReportTransferBinding; generation: number;
  started: boolean; chunks: Uint8Array<ArrayBuffer>[]; size: number; bytes?: Uint8Array<ArrayBuffer> };

/** Expected, bounded report delivery. Connection admission and recovery remain with OpenRTC. */
export class MobileResultReports {
  private generation = 0;
  private readonly pending = new Map<string, Pending>();
  private readonly loading = new Map<string, Promise<Uint8Array<ArrayBuffer>>>();

  constructor(private readonly context: (report: MarkdownReport) => ResultReportContext | undefined,
    private readonly request: (request: MarkdownReportRequest) => Promise<void>) {}

  private current(pending: Pending): void {
    const context = this.context(pending.binding.report);
    const expected = pending.context;
    if (pending.generation !== this.generation || this.pending.get(pending.binding.requestId) !== pending
      || !context || context.accountId !== expected.accountId || context.hostDeviceId !== expected.hostDeviceId
      || context.hostEpoch !== expected.hostEpoch || context.request.conversationId !== expected.request.conversationId
      || context.request.messageId !== expected.request.messageId
      || context.request.partId !== expected.request.partId || context.request.report.assetId !== expected.request.report.assetId
      || context.request.report.byteLength !== expected.request.report.byteLength || context.request.report.title !== expected.request.report.title) {
      throw new Error("Report authorization was retired.");
    }
  }

  async load(report: MarkdownReport): Promise<Uint8Array<ArrayBuffer>> {
    const context = this.context(report);
    if (!context) throw new Error("This report is unavailable in the current conversation.");
    const key = JSON.stringify(context);
    const existing = this.loading.get(key);
    if (existing) return existing;
    if (this.pending.size >= 4) throw new Error("Too many pending reports.");
    const binding = resultReportTransferBindingSchema.parse({ ...context.request,
      requestId: crypto.randomUUID(), hostEpoch: context.hostEpoch });
    const pending: Pending = { context, binding, generation: this.generation, started: false, chunks: [], size: 0 };
    this.pending.set(binding.requestId, pending);
    const work = (async () => {
      try {
        this.current(pending);
        const { hostEpoch: _epoch, ...request } = binding;
        await this.request(request);
        this.current(pending);
        if (!pending.bytes) throw new Error("Host response arrived without a verified report.");
        return pending.bytes;
      } finally {
        this.pending.delete(binding.requestId);
        pending.chunks = [];
        pending.bytes = undefined;
      }
    })();
    this.loading.set(key, work);
    try { return await work; } finally { if (this.loading.get(key) === work) this.loading.delete(key); }
  }

  async createSink(input: ResultReportTransferBinding, senderDeviceId: string): Promise<ReceiveSink<void>> {
    const binding = resultReportTransferBindingSchema.parse(input);
    const pending = this.pending.get(binding.requestId);
    if (!pending || pending.started || senderDeviceId !== pending.context.hostDeviceId
      || await conversationWorkspaceValueDigest(binding) !== await conversationWorkspaceValueDigest(pending.binding)) {
      throw new Error("Unsolicited or mismatched report transfer.");
    }
    this.current(pending);
    if (pending.started) throw new Error("Report transfer is already in progress.");
    pending.started = true;
    return { resumeOffset: 0,
      write: async (bytes) => {
        this.current(pending);
        if (pending.bytes || bytes.length > 64 * 1024 || pending.size + bytes.length > binding.report.byteLength) {
          throw new Error("Invalid report chunk.");
        }
        pending.chunks.push(Uint8Array.from(bytes));
        pending.size += bytes.length;
      },
      close: async () => {
        this.current(pending);
        if (pending.bytes) throw new Error("Report was already committed.");
        const bytes = new Uint8Array(pending.size);
        let offset = 0;
        for (const chunk of pending.chunks) { bytes.set(chunk, offset); offset += chunk.length; }
        await validateResultReportBytes(binding.report, bytes);
        this.current(pending);
        pending.chunks = [];
        pending.bytes = bytes;
      },
      verifySha256: async (hash) => { this.current(pending); return Boolean(pending.bytes) && hash === binding.report.assetId; },
      abort: async () => { pending.chunks = []; pending.bytes = undefined; },
    };
  }

  close(): void {
    this.generation += 1;
    for (const pending of this.pending.values()) { pending.chunks = []; pending.bytes = undefined; }
    this.pending.clear();
    this.loading.clear();
  }
}

/** Native clients retain an owner-only verified copy; browsers download Markdown. */
export async function openReceivedReport(report: MarkdownReport, bytes: Uint8Array<ArrayBuffer>, authorize: () => void): Promise<void> {
  await validateResultReportBytes(report, bytes);
  authorize();
  if (isTauri()) {
    await invoke("assistant_open_received_report", { report, bytes: Array.from(bytes) });
    return;
  }
  const url = URL.createObjectURL(new Blob([bytes], { type: "text/markdown;charset=utf-8" }));
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = report.title;
    anchor.hidden = true;
    document.body.append(anchor);
    try { anchor.click(); } finally { anchor.remove(); }
  } finally { setTimeout(() => URL.revokeObjectURL(url), 1_000); }
}
