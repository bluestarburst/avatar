/** Web builds must never construct the native OpenRTC client. */
export function OpenRTC(): never {
  throw new Error(
    "Native OpenRTC is unavailable in the Avatar web controller. Use the browser WASM runtime.",
  );
}

OpenRTC.native = OpenRTC;
