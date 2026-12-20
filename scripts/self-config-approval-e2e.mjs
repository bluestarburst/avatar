// Real-app check of owner approval for agent self-configuration, on a signed-out
// offline identity with its own data directory, control pipe and a mock Ollama.
//
//   node scripts/self-config-approval-e2e.mjs [--skip-build] [--shots <dir>]
//
// It never touches the installed app: the host runs under a unique identifier,
// `ASSISTANT_CTL_SOCKET` points `avatar` at that host's own pipe, and
// `OLLAMA_HOST` points at a throwaway server. Build from a tree with no `.env`.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, createWriteStream, existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { connectWebview } from "./lib/webview-cdp.mjs";
import { startScriptedModelServer, SCRIPTED_MODEL, messageText } from "./lib/scripted-model-server.mjs";

assert.equal(process.platform, "win32", "This check drives Windows WebView2.");
const root = fileURLToPath(new URL("../", import.meta.url));
const runId = randomBytes(6).toString("hex");
const identifier = `app.openrtc.avatar.researchers-${runId}`;
const shots = process.argv.includes("--shots") ? process.argv[process.argv.indexOf("--shots") + 1] : join(tmpdir(), identifier);
mkdirSync(shots, { recursive: true });
const log = createWriteStream(join(tmpdir(), `${identifier}.log`));
const pipe = `\\\\.\\pipe\\avatar-cli-e2e-${runId}`;
const binaryDir = join(root, "apps", "desktop", "src-tauri", "target", "debug");
const ctl = join(binaryDir, "avatar.exe");
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(ASSISTANT|VITE|OPENRTC|HERMES|OPENAI|ANTHROPIC|OPENROUTER|OLLAMA|FABRIC)_/i.test(name)));

function freePort() {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// A stand-in Ollama: pulls "succeed" instantly and every model reports a 64K context.
function startMockOllama(port) {
  const requests = [];
  const server = createHttpServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      requests.push(`${request.method} ${request.url}`);
      const json = (value) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
      if (request.url === "/api/version") return json({ version: "0.40.19" });
      if (request.url === "/api/pull") {
        response.writeHead(200, { "content-type": "application/x-ndjson" });
        return response.end('{"status":"pulling manifest"}\n{"status":"success"}\n');
      }
      if (request.url === "/api/show") {
        return json({ model_info: { "qwen3.context_length": 262144 }, parameters: "num_ctx 65536\n" });
      }
      return json({ models: [] });
    });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ server, requests })));
}

const env = baseEnv;
if (!process.argv.includes("--skip-build")) {
  for (const command of [
    ["pnpm", ["--filter", "@assistant/desktop", "run", "build"]],
    ["cargo", ["build", "--manifest-path", "apps/desktop/src-tauri/Cargo.toml", "--features", "custom-protocol", "--example", "temporary_researchers_host", "--bin", "avatar"]],
  ]) {
    const build = spawnSync(...command, { cwd: root, shell: command[0] === "pnpm", stdio: "inherit",
      env: { ...env, VITE_ASSISTANT_MANAGED_SETUP_VERSION: "1", ASSISTANT_HERMES_NATIVE_HARNESS_VERSION: "1" } });
    assert.equal(build.status, 0, "Build failed.");
  }
}
const executable = join(binaryDir, `temporary_researchers_host-${runId}.exe`);
copyFileSync(join(binaryDir, "examples", "temporary_researchers_host.exe"), executable);
writeFileSync(`${executable}.manifest`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0"><dependency>
<dependentAssembly><assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0"
processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*"/></dependentAssembly>
</dependency></assembly>`);
utimesSync(executable, new Date(), new Date());
assert.ok(existsSync(ctl), "avatar was not built.");

// Hermes is the installed, qualified one, read-only: this identity only points at it.
const installed = join(process.env.APPDATA, "app.openrtc.avatar.desktop", "hermes");
const release = JSON.parse(readFileSync(join(installed, "home", "managed-release.json"), "utf8"));
const hermes = join(installed, "releases", release.install_id, `hermes-agent-${release.version}`, "venv", "Scripts", "hermes.exe");
assert.ok(existsSync(hermes), "Install managed Hermes before running this check.");
const appData = join(process.env.APPDATA, identifier);
const home = join(appData, "hermes", "home");
mkdirSync(join(appData, "runtime-installations"), { recursive: true });
mkdirSync(home, { recursive: true });
writeFileSync(join(appData, "runtime-installations", "hermes.json"),
  JSON.stringify({ version: 1, selection: { ownership: "existing", executable: hermes } }));
// Signed out and offline: the identity is a fresh local device id, not an account's.
writeFileSync(join(appData, "assistant-device-id"), randomUUID());
writeFileSync(join(appData, "avatar-mode.json"), JSON.stringify({ version: 1, enabled: true }));
const workspace = join(tmpdir(), `${identifier}-workspace`);
mkdirSync(workspace, { recursive: true });
let app;
let gateway;
let page;
let mock;
let scripted;
const modelsDir = join(tmpdir(), `${identifier}-models`);
mkdirSync(modelsDir, { recursive: true });

function runCtl(args, { agent, input } = {}) {
  const child = spawn(ctl, args, { stdio: ["pipe", "pipe", "pipe"], env: {
    ...baseEnv, ASSISTANT_CTL_SOCKET: pipe, ...(agent ? { ASSISTANT_CTL_CALLER: "agent" } : {}) } });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  if (input) child.stdin.end(input); else child.stdin.end();
  const done = new Promise((resolve) => child.on("exit", (code) => resolve({ code, stdout, stderr })));
  return { child, done };
}

async function shoot(name) {
  const file = join(shots, `${name}.png`);
  writeFileSync(file, await page.screenshot());
  console.log(`screenshot ${file}`);
}

function cardText() {
  return page.evaluate(() => document.querySelector('section[aria-label="Approval center"]')?.innerText ?? "");
}

async function waitForCard(fragment) {
  const diagnose = async () => console.log("native pending:", JSON.stringify(await page.evaluate(() =>
    window.__TAURI_INTERNALS__.invoke("assistant_desktop_self_config_pending_approvals").catch((error) => String(error)))));
  await page.waitFor(`the approval card "${fragment}"`, (text) =>
    (document.querySelector('section[aria-label="Approval center"]')?.innerText ?? "").includes(text), [fragment], 30_000)
    .catch(async (error) => { await diagnose(); await shoot("card-missing"); throw error; });
}

async function clickCard(name) {
  const clicked = await page.evaluate((label) => {
    const button = [...document.querySelectorAll('section[aria-label="Approval center"] button')]
      .find((candidate) => (candidate.innerText || "").trim() === label);
    if (!button) return false;
    button.click();
    return true;
  }, name);
  assert.ok(clicked, `no ${name} button on the approval card`);
}

async function main() {
  const ollamaPort = await freePort();
  mock = await startMockOllama(ollamaPort);
  const debugPort = await freePort();
  scripted = await startScriptedModelServer({ models: [SCRIPTED_MODEL], async respond(body) {
    const tools = new Set((body.tools ?? []).map((tool) => tool.function.name));
    return tools.has("assistant_compatibility_probe")
      ? { toolCalls: [{ name: "assistant_compatibility_probe", arguments: { value: "OK" } }] } : { content: "OK" };
  } });
  writeFileSync(join(home, "config.yaml"),
    `model:
  default: ${SCRIPTED_MODEL}
  provider: custom
  base_url: ${scripted.baseUrl}
  context_length: 131072
`);
  app = spawn(executable, [], { cwd: tmpdir(), stdio: ["ignore", "pipe", "pipe"], env: {
    ...baseEnv,
    AVATAR_RESEARCHERS_TEST_RUN: runId,
    AVATAR_RESEARCHERS_FABRIC_HTTP_PORT: String(await freePort()),
    AVATAR_RESEARCHERS_FABRIC_PROXY_PORT: String(await freePort()),
    OPENRTC_API_KEY: `pk_test_${"0".repeat(40)}`,
    ASSISTANT_HERMES_WORKSPACE_DIR: workspace,
    ASSISTANT_CTL_SOCKET: pipe,
    OLLAMA_HOST: `http://127.0.0.1:${ollamaPort}`,
    OLLAMA_MODELS: modelsDir,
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
    env: { ...baseEnv, HERMES_HOME: home, ASSISTANT_HERMES_ROOT: home, HERMES_DESKTOP: "1",
      ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION: "1", ASSISTANT_HERMES_NATIVE_HANDOFF_VERSION: "1",
      ASSISTANT_HERMES_NATIVE_GOALS_VERSION: "1" } });
  gateway.stdout.pipe(log, { end: false });
  gateway.stderr.pipe(log, { end: false });
  page = await connectWebview(debugPort, { onConsole: (line) => log.write(`${line}\n`), timeoutMs: 180_000 });
  await page.waitFor("the signed-out Chat composer", () => {
    const input = document.querySelector('textarea[aria-label="Message to Avatar"]');
    return Boolean(input && !input.disabled && input.placeholder.startsWith("Message "));
  }, [], 240_000);
  // Wait for the control endpoint of this host.
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const probe = await runCtl(["capabilities"]).done;
    if (probe.code === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(attempt < 119, `control endpoint never opened: ${probe.stderr}`);
  }
  await shoot("0-before");

  const hosts = await runCtl(["config", "read", "--hosts"], { agent: true }).done;
  assert.equal(hosts.code, 0, hosts.stderr);
  const local = JSON.parse(hosts.stdout).hosts.find((host) => host.local);
  assert.ok(local?.deviceId && local.dataSource === "live" && Date.parse(local.updatedAt) > 0);

  const candidate = "hf.co/ggml-org/Inkling-2-Mini-GGUF:IQ4_NL";
  const inspect = await runCtl(["models", "inspect", candidate], { agent: true }).done;
  assert.equal(inspect.code, 0, inspect.stderr);
  const artifact = JSON.parse(inspect.stdout);
  assert.equal(artifact.modelRef, candidate);
  assert.ok(artifact.modelBytes > 0 && artifact.downloadBytes > artifact.modelBytes + 300_000_000,
    "The full download includes the vision projector as well as the quantized model");
  const unavailable = await runCtl(["models", "inspect", candidate.replace("IQ4_NL", "does-not-exist")], { agent: true }).done;
  assert.notEqual(unavailable.code, 0);
  assert.match(unavailable.stderr, /Check the exact public tag or quantization/);
  console.log(`Verified ${candidate}: ${artifact.modelBytes} weight bytes, ${artifact.downloadBytes} total bytes`);
  const wrongHost = await runCtl(["models", "pull", candidate, "--device", "other-device"], { agent: true }).done;
  assert.notEqual(wrongHost.code, 0);
  assert.match(wrongHost.stderr, /on this computer only/);
  assert.equal(await cardText(), "", "Inspection and a pull for another device must not raise a local approval");
  assert.equal(mock.requests.filter((line) => line === "POST /api/pull").length, 0);

  // 1. The owner's own terminal is not asked, whatever it changes.
  const owner = await runCtl(["models", "pull", "qwen3:0.6b"]).done;
  assert.equal(owner.code, 0, owner.stderr);
  assert.equal(JSON.parse(owner.stdout).readyModel, "qwen3:0.6b");
  assert.equal(await cardText(), "", "the owner's terminal command must not raise a card");
  console.log("owner terminal pull ran without a card");

  // 2. An agent's pull waits for the owner. Approve it.
  const pull = runCtl(["models", "pull", candidate, "--device", local.deviceId], { agent: true });
  await waitForCard(`Download model ${candidate}?`);
  const approval = await cardText();
  assert.ok(approval.includes(`avatar models pull ${candidate} --device ${local.deviceId}`), approval);
  assert.ok(approval.includes("Download to") && approval.includes(local.displayName), approval);
  const pullSeen = mock.requests.filter((line) => line === "POST /api/pull").length;
  assert.equal(pullSeen, 1, "nothing may be downloaded before approval (only the owner terminal pull)");
  await shoot("1-pull-awaiting-approval");
  await clickCard("Allow once");
  const pulled = await pull.done;
  assert.equal(pulled.code, 0, pulled.stderr);
  const pulledResult = JSON.parse(pulled.stdout);
  assert.equal(pulledResult.readyModel, candidate);
  assert.equal(pulledResult.meetsHermes64k, true);
  assert.equal(mock.requests.filter((line) => line === "POST /api/pull").length, 2);
  await page.waitFor("the card to close", () => !document.querySelector('section[aria-label="Approval center"]'), [], 15_000);
  await shoot("2-pull-approved");
  console.log("agent pull ran after approval");

  // 3. An agent's config apply against the shared default waits too. Deny it.
  const payload = JSON.stringify({ label: "e2e", modelConfigs: [{ configId: "default", name: "Default", entries: [
    { kind: "local", deviceId: "device", engine: "ollama", model: "qwen3:4b" }] }] });
  const apply = runCtl(["config", "apply", "-"], { agent: true, input: payload });
  await waitForCard("Apply configuration changes?");
  const text = await cardText();
  assert.ok(text.includes("default") && text.includes("shared default"), text);
  await shoot("3-apply-awaiting-approval");
  await clickCard("Deny");
  const denied = await apply.done;
  assert.notEqual(denied.code, 0);
  assert.ok(denied.stderr.includes("denied"), denied.stderr);
  await page.waitFor("the card to close", () => !document.querySelector('section[aria-label="Approval center"]'), [], 15_000);
  await shoot("4-apply-denied");
  console.log(`agent apply refused: ${denied.stderr.trim()}`);

  // 4. Dropping the marker does not help: Windows sees the process is not the owner's only when it is
  // inside the app's job, so a plain read-only command from an agent still runs.
  const read = await runCtl(["config", "read"], { agent: true }).done;
  assert.equal(read.code, 0, read.stderr);
  console.log("read-only commands from an agent need no approval");
}

try {
  await main();
  console.log("PASS");
} finally {
  page?.close();
  for (const child of [gateway, app]) {
    if (child?.pid) spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  }
  await scripted?.close?.();
  // The identity is throwaway: remove its data once its processes are gone.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  for (const dir of [appData, join(process.env.LOCALAPPDATA, identifier), modelsDir, workspace]) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
  mock?.server.close();
  log.end();
}
