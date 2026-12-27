// Runs inside the window of an isolated app (see `device-files-e2e.mjs`). It gives a signed-out
// app the shipped file code between devices, joined by a simulated OpenRTC link that the script
// carries from window to window and can cut. Rust, Fabric and the published transfer are real.
import { listen } from "@tauri-apps/api/event";
import { createDeviceSigningIdentity } from "../../packages/core/src/conversation/deviceIdentity.js";
import type { DeviceFiles } from "@assistant/core/browser";
import { FilesChannel } from "../../packages/core/src/files/channel.js";
import { createFileTransfers } from "../../packages/core/src/files/transfer.js";
import { FILE_BYTES_CHANNEL_DESCRIPTOR } from "../../packages/core/src/files/protocol.js";
import { canonicalJwk } from "../../apps/desktop/src/deviceEnrollmentHost.js";
import { createDesktopDeviceFiles } from "../../apps/desktop/src/deviceFiles.js";
import { handleInferenceChannelMessage } from "../../apps/desktop/src/inferenceChannelHost.js";
import { getNativePairedConversationDevice, pairNativeConversationDevice, removeNativeConversationDevice, revokeNativeConversationDevice } from "../../apps/desktop/src/tauriBridge.js";

declare global { interface Window { linkSend(message: string): void; deviceLink: unknown } }
type Crossing = { to: string; kind: "message" | "model"; message: unknown } | { to: string; kind: "open" | "close" | "cut"; stream: string } | { to: string; kind: "data"; stream: string; bytes: string };

/** A sender goes on while this much is under way, as on a real connection, and then waits for the receiver. */
const BUFFER = 4 * 1024 * 1024;
let up = true;
let under = 0;
let room: (() => void)[] = [];
const crossings = new Map<number, number>();
let sequence = 0;
async function send(crossing: Crossing): Promise<void> {
  while (up && under > BUFFER) await new Promise<void>((resolve) => { room.push(resolve); });
  if (!up) throw new Error("no route");
  const message = JSON.stringify({ sequence: ++sequence, ...crossing });
  crossings.set(sequence, message.length);
  under += message.length;
  window.linkSend(message);
}
function settle(id: number) {
  under -= crossings.get(id) ?? 0;
  crossings.delete(id);
  for (const go of room.splice(0)) go();
}

const streams = new Map<string, WritableStreamDefaultWriter<Uint8Array>>();
let receive: ((incoming: unknown) => boolean) | undefined;
function stream(peer: string, id: string) {
  const arriving = new TransformStream<Uint8Array, Uint8Array>();
  streams.set(id, arriving.writable.getWriter());
  return { readable: arriving.readable, writable: new WritableStream<Uint8Array>({
    write: (chunk) => send({ to: peer, kind: "data", stream: id, bytes: btoa(String.fromCharCode(...chunk)) }),
    close: () => send({ to: peer, kind: "close", stream: id }),
    abort: () => send({ to: peer, kind: "cut", stream: id }).catch(() => undefined),
  }) };
}
const client = {
  channels: {
    register: () => undefined, unregister: () => undefined,
    onIncomingChannel: (_id: string, handler: (incoming: unknown) => boolean) => { receive = handler; return () => { receive = undefined; }; },
    async openBi(peer: string) {
      const id = crypto.randomUUID();
      const opened = stream(peer, id);
      await send({ to: peer, kind: "open", stream: id });
      return opened;
    },
  },
  diagnostics: { applicationReadyConnections: () => [] },
  peers: { waitConnected: async (id: string) => ({ peerId: id }), identity: async (id: string) => ({ nodeId: id }) },
};

let identity: Awaited<ReturnType<typeof createDeviceSigningIdentity>>;
let devices: unknown[] = [];
let hosts: string[] = [];
let largest = 0;
const deviceFor = async (peer: string) => peer;
const files: DeviceFiles = createDesktopDeviceFiles({ identity: () => identity, paired: getNativePairedConversationDevice,
  link: () => ({ requestFiles: (device, message, options) => channel.request(device, message, options), sendFile: (peer, header, source, signal) => transfers.send(peer, header, source, signal) }) });
const channel = new FilesChannel({ deviceFor, peerFor: deviceFor, sendTo: (to, message) => send({ to, kind: "message", message }) },
  (message, sender, peer) => files.answer(message, sender, peer));
const transfers = createFileTransfers(client as never, { deviceFor, createSink: (header, sender) => files.createSink(header, sender),
  onProgress: (progress) => files.progress(progress), onError: () => undefined });

// The app asks its window for devices and answers. Signed out, that window has none, so its reply is completed here.
const asked = new Map<string, { action: string; args: { deviceId: string; request: { requestId: string }; limitMs: number } }>();
const looking = new Map<string, (answer: unknown) => void>();
void listen<{ id: string; action: string; args: never }>("assistant://ctl-ui-request", ({ payload }) => { asked.set(payload.id, payload); });
const original = window.fetch;
window.fetch = async (input, init) => {
  if (!String(input instanceof Request ? input.url : input).endsWith("assistant_desktop_ctl_ui_reply")) return original(input, init);
  const reply = JSON.parse(init!.body as string);
  for (let left = 40; !asked.has(reply.id) && left > 0; left -= 1) await new Promise((resolve) => setTimeout(resolve, 5));
  const { action, args } = asked.get(reply.id) ?? {};
  asked.delete(reply.id);
  let answer = reply;
  if (action === "files.devices") answer = { id: reply.id, result: { devices }, error: null };
  if (action === "files.request") {
    answer = await files.ask(args!.deviceId, args!.request as never, { limitMs: args!.limitMs })
      .then((result) => ({ id: reply.id, result: result ?? null, error: null }), (error: Error) => ({ id: reply.id, result: null, error: error.message }));
  }
  if (action === "inference.status") answer = { id: reply.id, result: { devices: hosts.map((deviceId) => ({ deviceId, enrolled: true, hosting: true })) }, error: null };
  if (action === "inference.request") {
    const result = await new Promise((resolve) => { looking.set(args!.request.requestId, resolve); void send({ to: args!.deviceId, kind: "model", message: args!.request }); });
    answer = { id: reply.id, result, error: null };
  }
  return original(input, { ...init, body: JSON.stringify(answer) });
};

window.deviceLink = {
  async start(deviceId: string, known: unknown[]) { devices = known; identity = await createDeviceSigningIdentity(deviceId); return canonicalJwk(identity.publicKey); },
  enroll: (hostDeviceId: string, deviceId: string, signingPublicKey: string) =>
    pairNativeConversationDevice({ deviceId, hostDeviceId, signingPublicKey, pairingEpoch: crypto.randomUUID(), pairedAt: new Date().toISOString() }),
  revoke: (deviceId: string) => revokeNativeConversationDevice(deviceId),
  remove: (deviceId: string) => removeNativeConversationDevice(deviceId),
  known(next: unknown[]) { devices = next; },
  /** Enrolled computers that answer model requests. */
  hosts(next: string[]) { hosts = next; },
  settle,
  async take(from: string, crossing: Crossing) {
    // The window answers later, over the same link.
    if (crossing.kind === "message") { void channel.accept(from, crossing.message).catch((error) => console.warn("file message refused", String(error))); return; }
    if (crossing.kind === "model") {
      const message = crossing.message as { type: string; requestId: string };
      if (message.type === "inference.response") { looking.get(message.requestId)?.(message); looking.delete(message.requestId); return; }
      void handleInferenceChannelMessage(message, from).catch((error) => ({ type: "inference.response", requestId: message.requestId, status: 403, body: String(error) }))
        .then((answer) => send({ to: from, kind: "model", message: answer }));
      return;
    }
    if (crossing.kind === "open") { const opened = stream(from, crossing.stream); setTimeout(() => receive?.({ type: "bi", remoteNodeId: from, stream: opened })); return; }
    const writer = streams.get(crossing.stream);
    if (crossing.kind === "data") {
      const bytes = Uint8Array.from(atob(crossing.bytes), (char) => char.charCodeAt(0));
      largest = Math.max(largest, bytes.byteLength);
      await writer?.write(bytes);
    } else {
      streams.delete(crossing.stream);
      if (crossing.kind === "close") await writer?.close(); else await writer?.abort(new Error("no route"));
    }
  },
  join() { up = true; },
  cut() { up = false; for (const id of [...crossings.keys()]) settle(id); for (const writer of streams.values()) void writer.abort(new Error("no route")).catch(() => undefined); streams.clear(); },
  largest: () => largest,
  ask: (deviceId: string, request: never) => files.ask(deviceId, request),
  preview: (deviceId: string, id: string, request: string) => files.preview(deviceId, id, request),
  progress: { first: -1, last: 0 },
  async fetch(deviceId: string, id: string) {
    const link = window.deviceLink as { progress: { first: number; last: number } };
    link.progress = { first: -1, last: 0 };
    return files.fetch(deviceId, id, (received) => { if (link.progress.first < 0) link.progress.first = received; link.progress.last = received; });
  },
};
