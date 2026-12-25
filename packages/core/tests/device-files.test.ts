import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signFileRequest, type FileRequest } from "../src/files/protocol.js";
import { fileHeader } from "../src/files/transfer.js";
import { linkedDevices, sha256 } from "./support/linked-devices.js";

const report = Uint8Array.from({ length: 3 * 1024 * 1024 + 7 }, (_, index) => (index * 31 + (index >> 9)) % 251);
const offer = { name: "report.pdf", size: report.byteLength, sha256: sha256(report) };
let devices: Awaited<ReturnType<typeof linkedDevices>>;
afterEach(() => { devices.close(); vi.useRealTimers(); });

/** Device b shares one file. */
async function share(more: { read?(offset: number): void } = {}) {
  const asked: FileRequest[] = [];
  devices = await linkedDevices((device) => device === "b" ? {
    answer: async (_sender, request) => { asked.push(request); return request.do === "offer" ? offer : { echo: request.do }; },
    read: async (_sender, _id, offset, length) => { more.read?.(offset); return report.subarray(offset, offset + length); },
  } : undefined);
  return { ...devices, asked };
}

describe("files between two devices", () => {
  it("brings the exact file, in pieces, with progress", async () => {
    const { a, segmentSizes } = await share();
    const seen: number[] = [];
    const [first, second] = await Promise.all([a.files.fetch("b", "1", (received) => seen.push(received)), a.files.fetch("b", "1")]);
    expect(first).toMatchObject({ name: "report.pdf", folder: "Downloads" });
    expect(second).toBe(first);
    expect(sha256(a.saved.get("report.pdf")!)).toBe(offer.sha256);
    expect(seen.at(-1)).toBe(report.byteLength);
    expect(seen.length).toBeGreaterThan(20);
    expect(Math.max(...segmentSizes)).toBeLessThan(64 * 1024);
    // The person may ask for the same file again later.
    a.saved.clear();
    await a.files.fetch("b", "1");
    expect(a.saved.size).toBe(1);
  });

  it("goes on where it stopped after the connection is lost", async () => {
    const { a, link } = await share();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const cut = a.files.fetch("b", "1", (received) => { if (received > 1_600_000) link.up = false; });
    const failed = expect(cut).rejects.toThrow(/interrupted/);
    await vi.waitFor(() => expect(link.up).toBe(false));
    await vi.advanceTimersByTimeAsync(120_000);
    await failed;
    vi.useRealTimers();
    expect(a.saved.size).toBe(0);
    link.up = true;
    await a.files.fetch("b", "1");
    expect(sha256(a.saved.get("report.pdf")!)).toBe(offer.sha256);
    expect(a.begun[0]).toBe(0);
    expect(a.begun.at(-1)).toBeGreaterThan(1_500_000);
  });

  it("moves a file over 256 MiB piece by piece, without holding it in memory", async () => {
    const size = 300 * 1024 * 1024;
    const block = new Uint8Array(1024 * 1024).map((_, index) => index % 249);
    const whole = createHash("sha256");
    for (let at = 0; at < size; at += block.length) whole.update(block);
    const sha = whole.digest("hex");
    devices = await linkedDevices((device) => device === "b" ? {
      answer: async () => ({ name: "film.mp4", size, sha256: sha }),
      read: async (_device, _id, offset, length) => block.slice(0, Math.min(length, size - offset)),
    } : undefined);
    const { a } = devices;
    const arriving = createHash("sha256");
    let received = 0;
    let peak = 0;
    Object.assign(a.store, {
      begin: async () => 0,
      write: async (_transfer: string, bytes: Uint8Array) => { arriving.update(bytes); received += bytes.length; peak = Math.max(peak, process.memoryUsage().arrayBuffers); },
      finish: async () => { expect(arriving.digest("hex")).toBe(sha); return { name: "film.mp4", folder: "Downloads" }; },
    });
    const before = process.memoryUsage().arrayBuffers;
    await a.files.fetch("b", "film");
    expect(received).toBe(size);
    expect((peak - before) / 1024 / 1024).toBeLessThan(150);
  }, 60_000);

  it("saves nothing when the file changed after it was offered", async () => {
    const { a } = await share({ read: (offset) => { if (offset === 0) report[5] = (report[5]! + 1) % 251; } });
    await expect(a.files.fetch("b", "1")).rejects.toThrow(/differs|damaged/);
    report[5] = (5 * 31) % 251;
    expect(a.saved.size).toBe(0);
  });

  it("takes only a file it asked for, from the device it asked", async () => {
    const { a, b } = await share();
    const header = fileHeader(crypto.randomUUID(), offer);
    await expect(b.transfers.send("peer-a", header, new File([report], offer.name, { type: header.mimeType }), new AbortController().signal)).rejects.toThrow(/Nobody asked/);
    await expect(a.files.createSink(header, "b")).rejects.toThrow(/Nobody asked/);
    expect(a.saved.size).toBe(0);
  });
});

describe("who may ask", () => {
  const find: FileRequest = { do: "find", request: "the lease", limit: 8 };

  it("answers an enrolled device and stops as soon as it is removed", async () => {
    const { a, removed, asked } = await share();
    expect(await a.files.ask("b", find)).toEqual({ echo: "find" });
    removed.add("a");
    await expect(a.files.ask("b", find)).rejects.toThrow(/not allowed/);
    await expect(a.files.fetch("b", "1")).rejects.toThrow(/not allowed/);
    expect(asked).toEqual([find]);
  });

  it("refuses a request signed by another device, changed on the way, or meant for another computer", async () => {
    const { a, identities, asked } = await share();
    const good = await signFileRequest(identities.a!, "b", find);
    const forged = { ...await signFileRequest({ ...identities.b!, deviceId: "a" }, "b", find) };
    for (const message of [forged, { ...good, request: { ...find, request: "passwords" } }, await signFileRequest(identities.a!, "c", find), { ...good, sender: "b" }]) {
      await expect(a.channel.request("b", { ...message, requestId: message === forged ? forged.requestId : crypto.randomUUID() }, { limitMs: 2_000 })).rejects.toThrow(/not allowed/);
    }
    expect(asked).toEqual([]);
  });

  it("says so when a device has no files to share, and refuses what the protocol does not know", async () => {
    const { b, a, asked } = await share();
    await expect(b.files.ask("a", find)).rejects.toThrow(/does not share files/);
    await expect(a.files.ask("b", { do: "read", path: "/etc/passwd" } as never)).rejects.toThrow();
    expect(asked).toEqual([]);
  });

  it("carries an answer that is larger than one message", async () => {
    const picture = `data:image/jpeg;base64,${"A".repeat(90_000)}`;
    devices = await linkedDevices((device) => device === "b" ? { answer: async () => ({ picture }) } : undefined);
    expect(await devices.a.files.ask("b", { do: "preview", id: "1", request: "" })).toEqual({ picture });
  });
});
