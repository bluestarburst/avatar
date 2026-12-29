// Xcode runs the Rust build in its own environment, so an exported key never
// reaches build.rs and the app would crash at launch. A project build setting
// carries it. This is the publishable key already in the web bundle.
const settingLine = /^        VITE_OPENRTC_API_KEY:.*\n/m;
const marker = "        ENABLE_BITCODE: false\n";

export function addIosPublicKey(spec, publicKey) {
  if (!/^pk_(?:live|test)_[A-Za-z0-9_-]+$/.test(publicKey)) throw new Error("VITE_OPENRTC_API_KEY must be an OpenRTC publishable app key.");
  const setting = `        VITE_OPENRTC_API_KEY: "${publicKey}"\n`;
  if (settingLine.test(spec)) return spec.replace(settingLine, setting);
  if (!spec.includes(marker)) throw new Error(`The generated iOS project changed: missing ${marker.trim()}`);
  return spec.replace(marker, marker + setting);
}
