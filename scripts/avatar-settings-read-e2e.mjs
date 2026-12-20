// Real-app check that Avatar answers "what is my config / profiles / model" from its own
// `avatar_settings_read` tool, on a signed-out offline identity with its own data directory.
//
//   node scripts/avatar-settings-read-e2e.mjs [--model <ollama-ref>] [--shots <dir>]
//        [--repeat <n>] [--ask "<prompt>"]...
//
// The host runs under a unique identifier, never joins an account, and shares only the
// installed Hermes release (read-only) and the local Ollama server. Build from a tree with
// no `.env` first, with VITE_ASSISTANT_MANAGED_SETUP_VERSION=1 and ASSISTANT_HERMES_NATIVE_HARNESS_VERSION=1
// set for both builds (`pnpm --filter @assistant/desktop run build`, then `cargo build --manifest-path
// apps/desktop/src-tauri/Cargo.toml --features custom-protocol --example temporary_researchers_host
// --bin avatar`). Each question must get exactly one reply, from the real settings.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { connectWebview } from "./lib/webview-cdp.mjs";

assert.equal(process.platform, "win32", "This check drives Windows WebView2.");
const arg = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const root = fileURLToPath(new URL("../", import.meta.url));
const runId = randomBytes(6).toString("hex");
const identifier = `app.openrtc.avatar.researchers-${runId}`;
const shots = arg("--shots", join(tmpdir(), identifier));
const model = arg("--model", "avatar-qwen3-5-4b:d8b0f5e9760c-64k");
const repeat = Number(arg("--repeat", "2"));
const asked = process.argv.flatMap((value, index) => value === "--ask" ? [process.argv[index + 1]] : []);
const questions = asked.length ? asked : [
  "What tools do you have to check config and profiles?",
  "What model are you running and what are my profiles?",
];
mkdirSync(shots, { recursive: true });
const log = createWriteStream(join(tmpdir(), `${identifier}.log`));
const pipe = `\\\\.\\pipe\\avatar-cli-e2e-${runId}`;
const binaryDir = join(root, "apps", "desktop", "src-tauri", "target", "debug");
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(ASSISTANT|VITE|OPENRTC|HERMES|OPENAI|ANTHROPIC|OPENROUTER|OLLAMA|FABRIC)_/i.test(name)));
const composer = 'textarea[aria-label="Message to Avatar"]';
const assistantArticles = 'article[aria-label="assistant message"]';

function freePort() {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const executable = join(binaryDir, `temporary_researchers_host-${runId}.exe`);
copyFileSync(join(binaryDir, "examples", "temporary_researchers_host.exe"), executable);
writeFileSync(`${executable}.manifest`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0"><dependency>
<dependentAssembly><assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0"
processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*"/></dependentAssembly>
</dependency></assembly>`);
utimesSync(executable, new Date(), new Date());
const ctl = join(binaryDir, "avatar.exe");
assert.ok(existsSync(ctl), "avatar was not built.");

// Hermes is the installed, qualified one, read-only: this identity only points at it.
const installed = join(process.env.APPDATA, "app.openrtc.avatar.desktop", "hermes");
const release = JSON.parse(readFileSync(join(installed, "home", "managed-release.json"), "utf8"));
const hermes = join(installed, "releases", release.install_id, `hermes-agent-${release.version}`, "venv", "Scripts", "hermes.exe");
assert.ok(existsSync(hermes), "Install managed Hermes before running this check.");
const appData = join(process.env.APPDATA, identifier);
const home = join(appData, "hermes", "home");
const workspace = join(tmpdir(), `${identifier}-workspace`);
mkdirSync(join(appData, "runtime-installations"), { recursive: true });
mkdirSync(home, { recursive: true });
mkdirSync(workspace, { recursive: true });
writeFileSync(join(appData, "runtime-installations", "hermes.json"),
  JSON.stringify({ version: 1, selection: { ownership: "existing", executable: hermes } }));
// Signed out and offline: a fresh local device id, not an account's. Keep-ready starts on.
const deviceId = randomUUID();
writeFileSync(join(appData, "assistant-device-id"), deviceId);
writeFileSync(join(appData, "avatar-mode.json"), JSON.stringify({ version: 1, enabled: true }));
// The real local Ollama, reached through a pass-through port so setup treats it as a plain
// custom endpoint instead of preparing its own managed local runtime.
const ollama = createHttpServer((request, response) => {
  const upstream = httpRequest({ host: "127.0.0.1", port: 11434, path: request.url, method: request.method, headers: request.headers },
    (reply) => { response.writeHead(reply.statusCode, reply.headers); reply.pipe(response); });
  upstream.on("error", () => response.destroy());
  request.pipe(upstream);
});
await new Promise((resolve) => ollama.listen(0, "127.0.0.1", resolve));
const endpoint = `http://127.0.0.1:${ollama.address().port}/v1`;
writeFileSync(join(home, "config.yaml"),
  `model:\n  default: ${model}\n  provider: custom\n  base_url: ${endpoint}\n  context_length: 65536\n`);

let app;
let gateway;
let page;
const replies = [];

function runCtl(args, input) {
  const child = spawn(ctl, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: { ...baseEnv, ASSISTANT_CTL_SOCKET: pipe } });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.end(input);
  return new Promise((resolve) => child.on("exit", (code) => resolve({ code, stdout, stderr })));
}

async function shoot(name) {
  const file = join(shots, `${name}.png`);
  writeFileSync(file, await page.screenshot());
  console.log(`screenshot ${file}`);
}

const snapshot = () => page.evaluate((selector) => {
  const articles = [...document.querySelectorAll(selector)];
  const last = articles.at(-1);
  return { count: articles.length, text: last?.innerText ?? "", card: Boolean(last?.querySelector('[aria-label="Avatar settings"]')),
    cardText: last?.querySelector('[aria-label="Avatar settings"]')?.innerText ?? "" };
}, assistantArticles);

function duplicatedParagraphs(text) {
  const seen = new Set();
  const repeated = [];
  for (const paragraph of text.split(/\n+/).map((line) => line.trim()).filter((line) => line.length > 40)) {
    if (seen.has(paragraph)) repeated.push(paragraph);
    seen.add(paragraph);
  }
  return repeated;
}

async function ask(label, prompt) {
  const before = (await snapshot()).count;
  await page.type(composer, prompt, { submit: true });
  await page.waitFor(`a reply to ${label}`, (selector, count) => document.querySelectorAll(selector).length > count,
    [assistantArticles, before], 240_000);
  // The reply is done once its text stops changing for a while (the host has no other public flag here).
  let previous = "";
  let stable = 0;
  for (let waited = 0; stable < 12 && waited < 480; waited += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const now = (await snapshot()).text;
    stable = now === previous && now.length > 0 ? stable + 1 : 0;
    previous = now;
  }
  const done = await snapshot();
  await shoot(label);
  const outcome = { label, prompt, added: done.count - before, text: done.text, card: done.card, cardText: done.cardText,
    repeated: duplicatedParagraphs(done.text) };
  replies.push(outcome);
  console.log(`--- ${label}: ${outcome.added} reply, card=${outcome.card}, repeated=${outcome.repeated.length}\n${done.text}\n`);
  return outcome;
}

async function main() {
  const debugPort = await freePort();
  app = spawn(executable, [], { cwd: workspace, stdio: ["ignore", "pipe", "pipe"], env: {
    ...baseEnv,
    AVATAR_RESEARCHERS_TEST_RUN: runId,
    AVATAR_RESEARCHERS_FABRIC_HTTP_PORT: String(await freePort()),
    AVATAR_RESEARCHERS_FABRIC_PROXY_PORT: String(await freePort()),
    OPENRTC_API_KEY: `pk_test_${"0".repeat(40)}`,
    ASSISTANT_HERMES_WORKSPACE_DIR: workspace,
    ASSISTANT_CTL_SOCKET: pipe,
    ASSISTANT_DISPATCH_TRACE: "1",
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debugPort}`,
  } });
  app.stdout.pipe(log, { end: false });
  app.stderr.pipe(log, { end: false });
  const adapter = join(home, "plugins", "assistant-native-conversation", "dashboard", "api.py");
  for (let attempt = 0; !existsSync(adapter); attempt += 1) {
    assert.ok(attempt < 480, "the app never installed its Hermes adapter");
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  gateway = spawn(hermes, ["--profile", "default", "gateway", "run", "--quiet"], {
    cwd: workspace, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    // The app launches Hermes with avatar on PATH, its pipe, and the agent marker.
    env: { ...baseEnv, PATH: `${binaryDir};${baseEnv.PATH ?? baseEnv.Path ?? ""}`, ASSISTANT_CTL_SOCKET: pipe,
      ASSISTANT_CTL_CALLER: "agent", HERMES_HOME: home, ASSISTANT_HERMES_ROOT: home, HERMES_DESKTOP: "1",
      ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION: "1", ASSISTANT_HERMES_NATIVE_HANDOFF_VERSION: "1",
      ASSISTANT_HERMES_NATIVE_GOALS_VERSION: "1" } });
  gateway.stdout.pipe(log, { end: false });
  gateway.stderr.pipe(log, { end: false });
  page = await connectWebview(debugPort, { onConsole: (line) => log.write(`${line}\n`), timeoutMs: 180_000 });
  await page.waitFor("the signed-out Chat composer", (selector) => {
    const input = document.querySelector(selector);
    return Boolean(input && !input.disabled && input.placeholder.startsWith("Message "));
  }, [composer], 240_000);
  const conversationConfig = join(home, "profiles", "assistant-companion", "config.yaml");
  for (let attempt = 0; attempt < 480; attempt += 1) {
    const config = existsSync(conversationConfig) ? readFileSync(conversationConfig, "utf8") : "";
    if (/avatar_settings_read|assistant-settings/.test(config) && /^ *- name: researcher\s*$/m.test(config)) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(attempt < 479, "Avatar's conversation profile never got its settings plugin and teammate routes");
  }
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if ((await runCtl(["capabilities"])).code === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(attempt < 119, "control endpoint never opened");
  }
  const keep = await runCtl(["ollama", "residency", "set", "on"]);
  console.log(`keep model ready: exit ${keep.code} ${keep.stdout.trim()} ${keep.stderr.trim()}`);
  await shoot("0-ready");
  for (let round = 1; round <= repeat; round += 1) {
    for (const [index, prompt] of questions.entries()) await ask(`q${index + 1}-round${round}`, prompt);
  }
  const bad = replies.filter((reply) => reply.added !== 1 || reply.repeated.length);
  console.log(JSON.stringify(replies.map(({ label, added, card, repeated }) => ({ label, added, card, repeated: repeated.length })), null, 1));
  assert.deepEqual(bad.map((reply) => reply.label), [], "every question gets exactly one reply with no repeated paragraph");
  // The first settings question reads the settings and shows the card; a follow-up may be answered
  // from that read, so it must carry the same real values in words.
  for (const reply of replies) {
    const words = reply.text.replace(reply.cardText, "");
    for (const real of [model, "Builder", "Orchestrator"])
      assert.ok(reply.text.includes(real), `${reply.label}: the reply states ${real}`);
    assert.ok(words.split(/\s+/).length < 90, `${reply.label}: the reply stays short`);
    if (!reply.label.startsWith("q1-")) continue;
    assert.ok(reply.card, `${reply.label}: the settings card is shown`);
    for (const real of ["Avatar", "Research", "Builder", "Orchestrator", "Keep model ready"])
      assert.ok(reply.cardText.includes(real), `${reply.label}: the card shows ${real}`);
  }
}

try {
  await main();
  console.log("PASS");
} catch (error) {
  if (page) writeFileSync(join(shots, "failure.png"), await page.screenshot().catch(() => Buffer.alloc(0)));
  throw error;
} finally {
  writeFileSync(join(shots, "replies.json"), JSON.stringify(replies, null, 1));
  // Keep Avatar's Hermes logs: the identity's data directory is deleted below.
  try { cpSync(join(home, "profiles", "assistant-companion", "logs"), join(shots, "companion-logs"), { recursive: true }); } catch {}
  page?.close();
  for (const child of [gateway, app]) {
    if (child?.pid) spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  }
  // The identity is throwaway: remove its data once its processes are gone.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const recorded = ["spawn-ledger.json", "gateway.pid"].flatMap((name) => {
    try { return [JSON.parse(readFileSync(join(home, name), "utf8"))].flat().map((entry) => entry.pid); } catch { return []; }
  }).filter(Number.isSafeInteger);
  for (const pid of recorded) spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  await new Promise((resolve) => setTimeout(resolve, 1000));
  if (!process.env.E2E_KEEP_DATA) for (const dir of [appData, join(process.env.LOCALAPPDATA, identifier), workspace]) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
  ollama.close();
  log.end();
}
