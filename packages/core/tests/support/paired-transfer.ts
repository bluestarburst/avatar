import type { TransferClient } from "openrtc-file-transfer";
export { createTransfer } from "openrtc-file-transfer";

// Model only the SDK's protected named-channel surface. Framing, chunks, integrity,
// ACKs, and cancellation are the actual published file-transfer implementation.
export function pairedAvenues(channelId: string, deviceIds = ["device-0", "device-1"]) {
  const endpoints: Array<{ receive?: (incoming: any) => boolean }> = [{}, {}];
  const segmentSizes: number[] = [];
  const clients = endpoints.map((endpoint, index) => ({
    channels: {
      register: () => undefined, unregister: () => undefined,
      onIncomingChannel: (_id: string, receive: (incoming: any) => boolean) => {
        endpoint.receive = receive; return () => { endpoint.receive = undefined; };
      },
      openBi: async (_peer: string, id: string) => {
        if (id !== channelId) throw new Error("Unexpected transfer channel.");
        const outgoing = new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) { segmentSizes.push(chunk.length); controller.enqueue(chunk); },
        });
        const returning = new TransformStream<Uint8Array, Uint8Array>();
        queueMicrotask(() => endpoints[1 - index]!.receive?.({ type: "bi", remoteNodeId: deviceIds[index]!,
          stream: { readable: outgoing.readable, writable: returning.writable } }));
        return { readable: returning.readable, writable: outgoing.writable };
      },
    },
    diagnostics: { applicationReadyConnections: () => [{ id: deviceIds[1 - index]!, remoteNodeId: deviceIds[1 - index]! }] },
    peers: { waitConnected: async (id: string) => ({ peerId: id }), identity: async (id: string) => ({ nodeId: id }) },
  } as unknown as TransferClient));
  return { clients, segmentSizes };
}
