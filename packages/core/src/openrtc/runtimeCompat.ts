export {
  isDeviceActive as isRuntimeDeviceActive,
  isDeviceConnectable,
  isDeviceRoutable,
} from "openrtc/runtime/device-status";

export type RuntimeByteArray = Uint8Array<ArrayBufferLike>;
export type RuntimeByteArrayLike = Uint8Array | ArrayBuffer;

export type JsonFrameHandler<T = unknown> = (value: T, payload: RuntimeByteArray) => void;

export interface JsonDecoderOptions {
  onInvalidJson?: (error: unknown, payload: RuntimeByteArray) => void;
}

const runtimeTextEncoder = new TextEncoder();
const runtimeTextDecoder = new TextDecoder();

function toUint8Array(bytes: RuntimeByteArrayLike): RuntimeByteArray {
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

function concatBytes(a: RuntimeByteArrayLike, b: RuntimeByteArrayLike): RuntimeByteArray {
  const left = toUint8Array(a);
  const right = toUint8Array(b);
  const combined = new Uint8Array(left.byteLength + right.byteLength);
  combined.set(left, 0);
  combined.set(right, left.byteLength);
  return combined;
}

export function encodeU32Frame(payload: RuntimeByteArrayLike): RuntimeByteArray {
  const body = toUint8Array(payload);
  const framed = new Uint8Array(4 + body.byteLength);
  new DataView(framed.buffer, framed.byteOffset, framed.byteLength).setUint32(0, body.byteLength, false);
  framed.set(body, 4);
  return framed;
}

export function createU32Decoder(
  onFrame: (payload: RuntimeByteArray) => void,
): (chunk: RuntimeByteArrayLike) => void {
  let buffer: RuntimeByteArray = new Uint8Array(0);
  return (chunk: RuntimeByteArrayLike) => {
    buffer = concatBytes(buffer, chunk);
    while (buffer.byteLength >= 4) {
      const length = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).getUint32(0, false);
      if (buffer.byteLength < 4 + length) break;
      onFrame(buffer.slice(4, 4 + length));
      buffer = buffer.slice(4 + length);
    }
  };
}

export function encodeJsonPayload(value: unknown): RuntimeByteArray {
  return runtimeTextEncoder.encode(JSON.stringify(value));
}

export function decodeJsonPayload<T = unknown>(payload: RuntimeByteArrayLike): T {
  return JSON.parse(runtimeTextDecoder.decode(toUint8Array(payload))) as T;
}

export function encodeJsonFrame(value: unknown): RuntimeByteArray {
  return encodeU32Frame(encodeJsonPayload(value));
}

export function createJsonDecoder<T = unknown>(
  onValue: JsonFrameHandler<T>,
  options: JsonDecoderOptions = {},
): (chunk: RuntimeByteArrayLike) => void {
  return createU32Decoder((payload) => {
    try {
      onValue(decodeJsonPayload<T>(payload), payload);
    } catch (error) {
      if (options.onInvalidJson) {
        options.onInvalidJson(error, payload);
        return;
      }
      throw error;
    }
  });
}
