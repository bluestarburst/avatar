import { invoke } from "@tauri-apps/api/core";
import { validateResultImageBytes, conversationWorkspaceValueDigest, type ToolResultImage, type ToolResultImageRequest,
  type ResultImageTransferBinding, type ReceiveSink } from "@assistant/core/conversation";

export interface ResultMediaStorage {
  read(namespace: string, image: ToolResultImage): Promise<string | null>;
  begin(namespace: string, image: ToolResultImage): Promise<string>;
  write(uploadId: string, bytes: Uint8Array): Promise<void>;
  finish(uploadId: string): Promise<ToolResultImage>;
  abort(uploadId: string): Promise<void>;
}

export const nativeResultMediaStorage: ResultMediaStorage = {
  read: (namespace, image) => invoke("assistant_mobile_result_media", { request: { type: "read", namespace, image } }),
  begin: (namespace, image) => invoke("assistant_mobile_result_media", { request: { type: "begin", namespace, image } }),
  write: async (uploadId, bytes) => { await invoke("assistant_mobile_result_media", { request: { type: "write", upload_id: uploadId, bytes: Array.from(bytes) } }); },
  finish: (uploadId) => invoke("assistant_mobile_result_media", { request: { type: "finish", upload_id: uploadId } }),
  abort: async (uploadId) => { await invoke("assistant_mobile_result_media", { request: { type: "abort", upload_id: uploadId } }); },
};

export interface ResultMediaContext {
  accountId: string;
  hostDeviceId: string;
  hostEpoch: string;
  request: Omit<ToolResultImageRequest, "requestId">;
}

type Pending = { context: ResultMediaContext; binding: ResultImageTransferBinding; namespace: string;
  generation: number; uploadId?: string; received: boolean; started: boolean };

/** Owns expected product results and durable storage, never a network connection. */
export class MobileResultMedia {
  private generation = 0;
  private readonly pending = new Map<string, Pending>();
  private readonly loading = new Map<string, Promise<string | null>>();

  constructor(private readonly storage: ResultMediaStorage,
    private readonly context: (image: ToolResultImage) => ResultMediaContext | undefined,
    private readonly request: (request: ToolResultImageRequest) => Promise<void>) {}

  async load(image: ToolResultImage): Promise<string | null> {
    const context = this.context(image);
    if (!context) return null;
    const generation = this.generation;
    const namespace = await conversationWorkspaceValueDigest({ accountId: context.accountId,
      hostDeviceId: context.hostDeviceId, hostEpoch: context.hostEpoch });
    const key = `${namespace}:${context.request.conversationId}:${context.request.messageId}:${context.request.toolCallId}:${image.assetId}`;
    const existing = this.loading.get(key);
    if (existing) return existing;
    const current = () => {
      const now = this.context(image);
      if (generation !== this.generation || !now || now.accountId !== context.accountId
        || now.hostDeviceId !== context.hostDeviceId || now.hostEpoch !== context.hostEpoch
        || now.request.conversationId !== context.request.conversationId
        || now.request.messageId !== context.request.messageId || now.request.toolCallId !== context.request.toolCallId) {
        throw new Error("Saved image request was retired.");
      }
    };
    const work = (async () => {
      current();
      let cached: string | null = null;
      try { cached = await this.storage.read(namespace, image); } catch { /* A damaged client copy can be fetched again. */ }
      current();
      if (cached) return cached;
      if (this.pending.size >= 4) throw new Error("Too many pending saved images.");
      const request = { ...context.request, requestId: crypto.randomUUID() };
      const pending: Pending = { context, binding: { ...request, hostEpoch: context.hostEpoch }, namespace,
        generation, received: false, started: false };
      this.pending.set(request.requestId, pending);
      try {
        await this.request(request);
        current();
        if (!pending.received) throw new Error("Host response arrived without a committed result image.");
        const saved = await this.storage.read(namespace, image);
        current();
        if (!saved) throw new Error("Committed result image is unavailable.");
        return saved;
      } finally {
        this.pending.delete(request.requestId);
        if (pending.uploadId) await this.storage.abort(pending.uploadId).catch(() => undefined);
      }
    })();
    this.loading.set(key, work);
    try { return await work; } finally { if (this.loading.get(key) === work) this.loading.delete(key); }
  }

  async createSink(binding: ResultImageTransferBinding, senderDeviceId: string): Promise<ReceiveSink<void>> {
    const pending = this.pending.get(binding.requestId);
    if (!pending || pending.started || senderDeviceId !== pending.context.hostDeviceId
      || await conversationWorkspaceValueDigest(binding) !== await conversationWorkspaceValueDigest(pending.binding)) {
      throw new Error("Unsolicited or mismatched saved image transfer.");
    }
    const current = () => {
      const context = this.context(binding.image);
      if (pending.generation !== this.generation || this.pending.get(binding.requestId) !== pending
        || !context || context.accountId !== pending.context.accountId || context.hostEpoch !== binding.hostEpoch
        || context.hostDeviceId !== senderDeviceId || context.request.conversationId !== binding.conversationId
        || context.request.messageId !== binding.messageId || context.request.toolCallId !== binding.toolCallId) {
        throw new Error("Saved image authorization was retired.");
      }
    };
    current();
    if (pending.started) throw new Error("Saved image transfer is already in progress.");
    pending.started = true;
    const uploadId = await this.storage.begin(pending.namespace, binding.image);
    pending.uploadId = uploadId;
    try { current(); } catch (error) { await this.storage.abort(uploadId).catch(() => undefined); throw error; }
    return {
      resumeOffset: 0,
      write: async (bytes) => { current(); await this.storage.write(uploadId, bytes); current(); },
      close: async () => {
        current();
        const saved = await this.storage.finish(uploadId);
        current();
        if (await conversationWorkspaceValueDigest(saved) !== await conversationWorkspaceValueDigest(binding.image)) {
          throw new Error("Saved image commit does not match its reference.");
        }
        pending.received = true;
        pending.uploadId = undefined;
      },
      verifySha256: async (hash) => { current(); return pending.received && hash === binding.image.assetId; },
      abort: async () => { await this.storage.abort(uploadId).catch(() => undefined); },
    };
  }

  close(): void {
    this.generation += 1;
    for (const pending of this.pending.values()) if (pending.uploadId) void this.storage.abort(pending.uploadId).catch(() => undefined);
    this.pending.clear();
    this.loading.clear();
  }
}

// Hosted clients retain verified assets in IndexedDB; native clients stream to disk.
const browserUploads = new Map<string, { key: string; image: ToolResultImage; chunks: Uint8Array<ArrayBuffer>[]; size: number }>();
let mediaDb: Promise<IDBDatabase> | undefined;
function database(): Promise<IDBDatabase> {
  return mediaDb ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("assistant-result-media", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("images");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { mediaDb = undefined; reject(new Error("Saved image storage is unavailable.")); };
    request.onblocked = () => { mediaDb = undefined; reject(new Error("Saved image storage is blocked.")); };
  });
}
async function storedBytes(key: string, bytes?: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer> | null> {
  const db = await database();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("images", bytes ? "readwrite" : "readonly");
    const request = bytes ? transaction.objectStore("images").put(bytes, key) : transaction.objectStore("images").get(key);
    transaction.oncomplete = () => resolve(bytes ?? request.result ?? null);
    transaction.onerror = transaction.onabort = () => reject(new Error("Could not save result image."));
  });
}
function mediaKey(namespace: string, image: ToolResultImage): string {
  if (!/^[a-f0-9]{64}$/u.test(namespace) || !/^[a-f0-9]{64}$/u.test(image.assetId)) throw new Error("Invalid image storage scope.");
  return `${namespace}:${image.assetId}`;
}
export const browserResultMediaStorage: ResultMediaStorage = {
  read: async (namespace, image) => {
    const bytes = await storedBytes(mediaKey(namespace, image));
    if (!bytes) return null;
    await validateResultImageBytes(image, bytes);
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 32 * 1024) binary += String.fromCharCode(...bytes.subarray(offset, offset + 32 * 1024));
    return `data:${image.mimeType};base64,${btoa(binary)}`;
  },
  begin: async (namespace, image) => {
    const key = mediaKey(namespace, image);
    if (browserUploads.size >= 4 || image.byteLength < 1 || image.byteLength > 8 * 1024 * 1024) throw new Error("Too many pending result images.");
    const id = crypto.randomUUID();
    browserUploads.set(id, { key, image, chunks: [], size: 0 });
    return id;
  },
  write: async (id, bytes) => {
    const upload = browserUploads.get(id);
    if (!upload || bytes.length > 64 * 1024 || upload.size + bytes.length > upload.image.byteLength) throw new Error("Invalid result image chunk.");
    upload.chunks.push(Uint8Array.from(bytes));
    upload.size += bytes.length;
  },
  finish: async (id) => {
    const upload = browserUploads.get(id);
    if (!upload) throw new Error("Result image receiver was retired.");
    browserUploads.delete(id);
    const bytes = new Uint8Array(upload.size);
    let offset = 0;
    for (const chunk of upload.chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    await validateResultImageBytes(upload.image, bytes);
    await storedBytes(upload.key, bytes);
    return upload.image;
  },
  abort: async (id) => { browserUploads.delete(id); },
};
