import { assertAsset } from "./check-model-assets.mjs";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import assert from "node:assert/strict";

const source = readFileSync(".env.example", "utf8");
const defaults = parseEnv(source);
const rules = {
  OPENRTC_API_KEY: /^pk_live_[\w.-]+$/,
  VITE_OPENRTC_API_KEY: /^pk_live_[\w.-]+$/,
  VITE_ASSISTANT_FIREBASE_API_KEY: /^AIza[\w-]{35}$/,
  VITE_ASSISTANT_FIREBASE_APP_ID: /^1:\d+:web:[a-f0-9]+$/,
  VITE_ASSISTANT_FIREBASE_AUTH_DOMAIN: /^[a-z0-9-]+\.firebaseapp\.com$/,
  VITE_ASSISTANT_FIREBASE_PROJECT_ID: /^[a-z0-9-]+$/,
};
assert.deepEqual(Object.keys(defaults).sort(), Object.keys(rules).sort());
assert.equal(source.split(/\r?\n/).filter(line => line.trim() && !line.trimStart().startsWith("#")).length, Object.keys(rules).length);
for (const [key, rule] of Object.entries(rules)) assert.ok(rule.test(defaults[key]), "Invalid public field " + key);
assert.ok(defaults.OPENRTC_API_KEY === defaults.VITE_OPENRTC_API_KEY);
assert.ok(defaults.VITE_ASSISTANT_FIREBASE_AUTH_DOMAIN === defaults.VITE_ASSISTANT_FIREBASE_PROJECT_ID + ".firebaseapp.com");

const paths = execFileSync("git", ["ls-files", "-z"], {encoding: "utf8"}).split("\0").filter(Boolean);
// The website's Worker name and domain are public; it holds no account ID or secret.
const publicDeployConfig = "apps/avatar-web/wrangler.jsonc";
for (const path of paths) {
  assert.ok(path === publicDeployConfig || !/(^|\/)(\.env($|\.(?!example$))|\.firebaserc|firebase\.json|wrangler\.|service[-_]?account|.*\.(pem|p8|p12|pfx|jks|key|mobileprovision)$)|^apps\/firebase\/(?!auth-broker\/)/i.test(path), "Private path " + path);
  assertAsset(path);
  const bytes = readFileSync(path);
  if (bytes.includes(0)) continue;
  const text = bytes.toString();
  assert.ok(!/-----BEGIN (?:EC |RSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----|\b(?:sk_(?:live|test)_|gh[pousr]_|github_pat_)[\w-]{16,}/.test(text), "Credential pattern in " + path);
  if (path.startsWith(".github/workflows/")) assert.ok(!/secrets[.[]|pull_request_target|write-all|contents:\s*write/i.test(text), "Privileged workflow " + path);
}
console.log("Validated public defaults and", paths.length, "tracked paths.");
