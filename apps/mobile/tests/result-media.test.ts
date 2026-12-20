import { describe, expect, it, vi } from "vitest";
import { MobileResultMedia, type ResultMediaContext, type ResultMediaStorage } from "../src/resultMedia.js";
import { validateResultImageBytes, type ToolResultImage, type ToolResultImageRequest } from "@assistant/core/conversation";

async function fixture() {
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  const assetId = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const image: ToolResultImage = { assetId, byteLength: bytes.length, mimeType: "image/png" };
  const context: ResultMediaContext = { accountId: "account", hostDeviceId: "host", hostEpoch: "epoch",
    request: { conversationId: "chat", messageId: "message", toolCallId: "capture", image } };
  const saved = new Map<string, string>();
  const uploads = new Map<string, { key: string; image: ToolResultImage; chunks: Uint8Array[] }>();
  const storage: ResultMediaStorage = {
    read: vi.fn(async (namespace, image) => saved.get(`${namespace}:${image.assetId}`) ?? null),
    begin: vi.fn(async (namespace, image) => {
      const id = crypto.randomUUID(); uploads.set(id, { key: `${namespace}:${image.assetId}`, image, chunks: [] }); return id;
    }),
    write: async (id, bytes) => { uploads.get(id)!.chunks.push(bytes); },
    finish: async (id) => {
      const upload = uploads.get(id)!;
      const bytes = Uint8Array.from(Buffer.concat(upload.chunks));
      await validateResultImageBytes(upload.image, bytes);
      saved.set(upload.key, `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`);
      uploads.delete(id); return upload.image;
    },
    abort: vi.fn(async (id) => { uploads.delete(id); }),
  };
  return { bytes, image, context, storage, uploads };
}

describe("mobile durable result media", () => {
  it("persists a verified expected image and reloads without the live frame or request owner", async () => {
    const { bytes, image, context, storage } = await fixture();
    let media!: MobileResultMedia;
    const request = vi.fn(async (request: ToolResultImageRequest) => {
      const sink = await media.createSink({ ...request, hostEpoch: context.hostEpoch }, "host");
      await sink.write(bytes.subarray(0, 8)); await sink.write(bytes.subarray(8));
      await sink.close(); expect(await sink.verifySha256!(image.assetId)).toBe(true);
    });
    media = new MobileResultMedia(storage, () => context, request);
    const results = await Promise.all([media.load(image), media.load(image)]);
    expect(results[0]).toContain("data:image/png;base64,");
    expect(results[1]).toBe(results[0]); expect(request).toHaveBeenCalledTimes(1);
    media.close();
    const reopened = new MobileResultMedia(storage, () => context, request);
    expect(await reopened.load(image)).toBe(results[0]); expect(request).toHaveBeenCalledTimes(1);
  });

  it("rejects wrong peer, epoch and tool identity; admits only one concurrent sink", async () => {
    const { bytes, image, context, storage } = await fixture();
    let media!: MobileResultMedia;
    media = new MobileResultMedia(storage, () => context, async (request) => {
      const binding = { ...request, hostEpoch: context.hostEpoch };
      await expect(media.createSink(binding, "other-host")).rejects.toThrow("Unsolicited");
      await expect(media.createSink({ ...binding, hostEpoch: "old" }, "host")).rejects.toThrow("Unsolicited");
      await expect(media.createSink({ ...binding, toolCallId: "other" }, "host")).rejects.toThrow("Unsolicited");
      const sinks = await Promise.allSettled([media.createSink(binding, "host"), media.createSink(binding, "host")]);
      expect(sinks.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const result = sinks.find((result) => result.status === "fulfilled")!;
      if (result.status !== "fulfilled") throw new Error("No sink");
      await result.value.write(bytes); await result.value.close();
    });
    expect(await media.load(image)).toContain("data:image/png");
    expect(storage.begin).toHaveBeenCalledTimes(1);
  });

  it("aborts an in-flight sink after context retirement and refuses an ACK without a committed image", async () => {
    const { image, context, storage, uploads } = await fixture();
    let current: ResultMediaContext | undefined = context;
    let media!: MobileResultMedia;
    media = new MobileResultMedia(storage, () => current, async (request) => {
      const sink = await media.createSink({ ...request, hostEpoch: context.hostEpoch }, "host");
      current = undefined; media.close();
      await expect(sink.write(new Uint8Array([1]))).rejects.toThrow("retired");
    });
    await expect(media.load(image)).rejects.toThrow("retired");
    expect(uploads.size).toBe(0);
    current = context;
    const premature = new MobileResultMedia(storage, () => current, async () => undefined);
    await expect(premature.load(image)).rejects.toThrow("without a committed");
  });
});
