import { z } from "zod";
import type { DeviceSigningIdentity } from "../conversation/deviceIdentity.js";
import { fileOfferSchema, fileRequestSchema, signFileRequest, verifyFileRequest, type FileOffer, type FileRequest, type SignedFileRequest } from "./protocol.js";
import { fileHeader, streamedFile, type FileTransferHeader, type ReceiveSink, type TransferProgress } from "./transfer.js";

/** Asking takes seconds; a checksum of a very large file takes longer. */
const ANSWER_MS = 45_000;
const OFFER_MS = 10 * 60_000;
/** Nothing arriving for this long means the connection is gone. The person decides whether to go on. */
const STALLED_MS = 45_000;
/** Both computers read the whole file once for its SHA-256, before the first byte and after the last. */
const READ_BYTES_PER_MS = 20_000;
const INTERRUPTED = "The connection was interrupted. Try again to go on where it stopped.";

export interface FilesLink {
  requestFiles(deviceId: string, message: SignedFileRequest, options: { limitMs?: number; signal?: AbortSignal }): Promise<unknown>;
  sendFile(peerId: string, header: FileTransferHeader, source: File, signal: AbortSignal): Promise<unknown>;
}

export interface SavedFile { name: string; folder: string; transferId: string }

/** Where this device keeps the files it asked for. */
export interface FileStore {
  /** Returns how much of the file is already here. */
  begin(transferId: string, offer: FileOffer & { from: string; id: string }): Promise<number>;
  write(transferId: string, bytes: Uint8Array): Promise<void>;
  checkpoint(transferId: string): Promise<void>;
  /** Saves the file if its SHA-256 is right, and fails otherwise. */
  finish(transferId: string): Promise<Omit<SavedFile, "transferId">>;
  /** Stops, and keeps what has arrived. */
  pause(transferId: string): Promise<void>;
}

/** A computer that answers for its own files. A phone has none. */
export interface FileSource {
  /** The key saved when `deviceId` enrolled, or nothing when it is not enrolled or was removed. */
  key(deviceId: string): Promise<JsonWebKey | undefined>;
  /** Checks the device and this computer's choices again, then answers. */
  answer(deviceId: string, request: FileRequest): Promise<unknown>;
  read(deviceId: string, id: string, offset: number, length: number): Promise<Uint8Array>;
}

const previewSchema = z.object({ picture: z.string().startsWith("data:image/jpeg;base64,").optional(), excerpt: z.string().max(2000).optional() });

interface Arrival {
  from: string;
  id: string;
  offer: FileOffer;
  signal: AbortSignal;
  moved(received: number): void;
  saved(file: SavedFile): void;
  failed(error: unknown): void;
}

export type FileProgress = (received: number, size: number) => void;

/** File requests between this device and the others, and the files themselves. */
export class DeviceFiles {
  private previews: Promise<unknown> = Promise.resolve();
  private readonly arriving = new Map<string, Arrival>();
  private readonly fetching = new Map<string, Promise<SavedFile>>();
  private readonly offered = new Map<string, FileOffer>();
  private readonly sending = new Map<string, AbortController>();

  constructor(private readonly options: {
    link(): FilesLink | null | undefined;
    identity(): DeviceSigningIdentity | null | undefined;
    store: FileStore;
    source?: FileSource;
  }) {}

  async ask(deviceId: string, request: FileRequest, options: { limitMs?: number; signal?: AbortSignal } = { limitMs: ANSWER_MS }): Promise<unknown> {
    const link = this.options.link();
    const identity = this.options.identity();
    if (!link || !identity) throw new Error("Your devices are not connected yet.");
    return link.requestFiles(deviceId, await signFileRequest(identity, deviceId, request), options);
  }

  /** A small picture and the matching words, for a card. One at a time, so they never hold up a search. */
  preview(deviceId: string, id: string, request: string): Promise<z.infer<typeof previewSchema>> {
    const next = this.previews.catch(() => undefined).then(async () => previewSchema.parse(await this.ask(deviceId, { do: "preview", id, request: request.slice(0, 500) })));
    this.previews = next;
    return next;
  }

  /** Brings one file here. Asking again after an interruption goes on where it stopped. */
  fetch(from: string, id: string, progress?: FileProgress): Promise<SavedFile> {
    const key = `${from}\0${id}`;
    const running = this.fetching.get(key);
    if (running) return running;
    const work = this.bring(from, id, progress).finally(() => this.fetching.delete(key));
    this.fetching.set(key, work);
    return work;
  }

  private async bring(from: string, id: string, progress?: FileProgress): Promise<SavedFile> {
    const offer = fileOfferSchema.parse(await this.ask(from, { do: "offer", id }, { limitMs: OFFER_MS }));
    const transferId = crypto.randomUUID();
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waiting = (checking: boolean) => {
      clearTimeout(timer);
      timer = setTimeout(() => stop.abort(new Error(INTERRUPTED)), STALLED_MS + (checking ? offer.size / READ_BYTES_PER_MS : 0));
    };
    try {
      return await new Promise<SavedFile>((resolve, reject) => {
        stop.signal.addEventListener("abort", () => reject(stop.signal.reason), { once: true });
        waiting(true);
        this.arriving.set(transferId, { from, id, offer, signal: stop.signal, saved: resolve, failed: reject,
          moved: (received) => { waiting(received === offer.size); progress?.(received, offer.size); } });
        // The file is here once it is saved; this answer only says why it is not coming.
        void this.ask(from, { do: "send", id, transferId }, { signal: stop.signal }).catch(reject);
      });
    } finally {
      clearTimeout(timer);
      this.arriving.delete(transferId);
      stop.abort(new Error(INTERRUPTED));
      await this.options.store.pause(transferId).catch(() => undefined);
    }
  }

  /** Only a file this device asked for, from the device it asked. */
  async createSink(header: FileTransferHeader, sender: string): Promise<ReceiveSink<void>> {
    const arrival = this.arriving.get(header.transferId);
    if (!arrival || arrival.from !== sender || header.name !== arrival.offer.name || header.size !== arrival.offer.size || header.sha256 !== arrival.offer.sha256) {
      throw new Error("Nobody asked for this file.");
    }
    const { store } = this.options;
    const { transferId } = header;
    const guard = async <T>(work: () => Promise<T>): Promise<T> => {
      if (this.arriving.get(transferId) !== arrival) throw new Error("This file is no longer wanted.");
      try { return await work(); } catch (error) { arrival.failed(error); throw error; }
    };
    let saved: SavedFile | undefined;
    return {
      bodyPolicy: { requiresReceiverWait: false, signal: arrival.signal, beforeAttempt: async () => undefined },
      resumeOffset: await guard(() => store.begin(transferId, { ...arrival.offer, from: arrival.from, id: arrival.id })),
      write: (bytes) => guard(() => store.write(transferId, bytes)),
      checkpoint: () => guard(() => store.checkpoint(transferId)),
      close: async () => undefined,
      verifySha256: async (sha256) => {
        saved = await guard(async () => {
          if (sha256 !== arrival.offer.sha256) throw new Error("The file arrived damaged, so it was not saved. Try again.");
          return { ...await store.finish(transferId), transferId };
        });
        return true;
      },
      commit: async () => { if (saved) arrival.saved(saved); },
      abort: async () => { await store.pause(transferId).catch(() => undefined); },
    };
  }

  progress({ transferId, transferredBytes, direction }: TransferProgress): void {
    if (direction === "receive") this.arriving.get(transferId)?.moved(transferredBytes);
  }

  /** A question from another device. Its own computer decides what it may see. */
  async answer(message: SignedFileRequest, sender: string, peerId: string): Promise<unknown> {
    const { source } = this.options;
    if (!source) throw new Error("This device does not share files.");
    const key = message.sender === sender && message.target === this.options.identity()?.deviceId ? await source.key(sender) : undefined;
    if (!key || !await verifyFileRequest(message, key)) throw new Error("This device is not allowed to use files here.");
    const request = fileRequestSchema.parse(message.request);
    if (request.do === "send") return this.send(source, sender, peerId, request);
    const result = await source.answer(sender, request);
    if (request.do === "take") {
      if (request.from === message.target) throw new Error("This file is already there.");
      const { name, folder } = await this.fetch(request.from, request.id);
      return { name, folder };
    }
    if (request.do === "offer") {
      if (this.offered.size > 200) this.offered.delete(this.offered.keys().next().value!);
      this.offered.set(`${sender}\0${request.id}`, fileOfferSchema.parse(result));
    }
    return result;
  }

  private async send(source: FileSource, sender: string, peerId: string, { id, transferId }: Extract<FileRequest, { do: "send" }>): Promise<unknown> {
    const link = this.options.link();
    const key = `${sender}\0${id}`;
    const offer = this.offered.get(key);
    if (!link || !offer) throw new Error("Ask for this file again.");
    // A new attempt takes over from one that still waits for a lost connection.
    this.sending.get(key)?.abort(new Error("The file was asked for again."));
    const stop = new AbortController();
    this.sending.set(key, stop);
    try {
      await link.sendFile(peerId, fileHeader(transferId, offer), streamedFile(offer, (offset, length) => source.read(sender, id, offset, length)), stop.signal);
      return {};
    } finally {
      if (this.sending.get(key) === stop) this.sending.delete(key);
    }
  }
}
