declare module "*?url" {
  const url: string;
  export default url;
}

declare module "pocket-onnxruntime/wasm" { export { env } from "onnxruntime-web"; }
