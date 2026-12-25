// Starts Avatar as one more, separate computer: signed out, with its own data directory, ports and
// window profile. Hermes is the installed, qualified one, used read-only. Everything made for the
// run is removed by `close`.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { connectWebview } from "./webview-cdp.mjs";
import { SCRIPTED_MODEL } from "./scripted-model-server.mjs";

assert.equal(process.platform, "win32", "This check drives Windows WebView2.");
const binaryDir = fileURLToPath(new URL("../../apps/desktop/src-tauri/target/debug", import.meta.url));
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(ASSISTANT|VITE|OPENRTC|HERMES|OPENAI|ANTHROPIC|OPENROUTER|OLLAMA|FABRIC)_/i.test(name)));
export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const composer = 'textarea[aria-label="Message to Avatar"]';

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** `modelUrl` is the scripted model. `ollama` is where the app looks for local models: nowhere, a given address, or "own" for this computer's. */
export async function startIsolatedAvatar({ modelUrl, logFile, ollama }) {
  const runId = randomBytes(6).toString("hex");
  const identifier = `app.openrtc.avatar.researchers-${runId}`;
  const deviceId = randomUUID();
  const log = createWriteStream(logFile);
  const pipe = `\\\\.\\pipe\\avatar-files-e2e-${runId}`;
  const installed = join(process.env.APPDATA, "app.openrtc.avatar.desktop", "hermes");
  const release = JSON.parse(readFileSync(join(installed, "home", "managed-release.json"), "utf8"));
  const hermes = join(installed, "releases", release.install_id, `hermes-agent-${release.version}`, "venv", "Scripts", "hermes.exe");
  assert.ok(existsSync(hermes), "Install managed Hermes before running this check.");
  const appData = join(process.env.APPDATA, identifier);
  const localData = join(process.env.LOCALAPPDATA, identifier);
  const home = join(appData, "hermes", "home");
  const workspace = join(tmpdir(), `${identifier}-workspace`);
  const executable = join(binaryDir, `temporary_researchers_host-${runId}.exe`);
  let app;
  let gateway;
  let page;

  async function close() {
    page?.close();
    const recorded = ["spawn-ledger.json", "gateway.pid"].flatMap((name) => {
      try { return [JSON.parse(readFileSync(join(home, name), "utf8"))].flat().map((entry) => entry.pid); } catch { return []; }
    }).filter(Number.isSafeInteger);
    for (const pid of [gateway?.pid, app?.pid, ...recorded]) if (pid) spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    await wait(2000);
    for (const path of [appData, localData, workspace, executable, `${executable}.manifest`]) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    log.end();
  }

  try {
    for (const directory of [join(appData, "runtime-installations"), home, workspace]) mkdirSync(directory, { recursive: true });
    writeFileSync(join(appData, "runtime-installations", "hermes.json"), JSON.stringify({ version: 1, selection: { ownership: "existing", executable: hermes } }));
    writeFileSync(join(appData, "assistant-device-id"), deviceId);
    writeFileSync(join(home, "config.yaml"), `model:\n  default: ${SCRIPTED_MODEL}\n  provider: custom\n  base_url: ${modelUrl}\n  context_length: 131072\n`);
    copyFileSync(join(binaryDir, "examples", "temporary_researchers_host.exe"), executable);
    writeFileSync(`${executable}.manifest`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0"><dependency>
<dependentAssembly><assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0"
processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*"/></dependentAssembly>
</dependency></assembly>`);
    utimesSync(executable, new Date(), new Date());

    const debugPort = await freePort();
    app = spawn(executable, [], { cwd: workspace, stdio: ["ignore", "pipe", "pipe"], env: {
      ...baseEnv, AVATAR_RESEARCHERS_TEST_RUN: runId, OPENRTC_API_KEY: `pk_test_${"0".repeat(40)}`,
      AVATAR_RESEARCHERS_FABRIC_HTTP_PORT: String(await freePort()), AVATAR_RESEARCHERS_FABRIC_PROXY_PORT: String(await freePort()),
      ASSISTANT_HERMES_WORKSPACE_DIR: workspace, ASSISTANT_CTL_SOCKET: pipe, ASSISTANT_FILE_SEARCH_IDLE_SECONDS: "1",
      ...(ollama === "own" ? {} : { OLLAMA_HOST: ollama ?? `http://127.0.0.1:${await freePort()}` }),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debugPort}`,
    } });
    for (const stream of [app.stdout, app.stderr]) stream.pipe(log, { end: false });
    const adapter = join(home, "plugins", "assistant-native-conversation", "dashboard", "api.py");
    for (let left = 480; !existsSync(adapter); left -= 1) { assert.ok(left > 0, "the app never installed its Hermes adapter"); await wait(500); }
    gateway = spawn(hermes, ["--profile", "default", "gateway", "run", "--quiet"], { cwd: workspace, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
      env: { ...baseEnv, PATH: `${binaryDir};${baseEnv.PATH ?? baseEnv.Path ?? ""}`, ASSISTANT_CTL_SOCKET: pipe, ASSISTANT_CTL_CALLER: "agent",
        HERMES_HOME: home, ASSISTANT_HERMES_ROOT: home, HERMES_DESKTOP: "1", ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION: "1",
        ASSISTANT_HERMES_NATIVE_HANDOFF_VERSION: "1", ASSISTANT_HERMES_NATIVE_GOALS_VERSION: "1" } });
    for (const stream of [gateway.stdout, gateway.stderr]) stream.pipe(log, { end: false });
    page = await connectWebview(debugPort, { onConsole: (line) => log.write(`${line}\n`), timeoutMs: 180_000 });
    // First-run setup is covered elsewhere, so close its walkthrough as Finish does.
    await page.waitFor("the app page", () => {
      if (!document.querySelector("main#app")?.childElementCount) return false;
      const key = "assistant.desktop.onboarding.v1";
      const value = JSON.stringify({ version: 1, completed: true, completedSteps: ["install", "models", "defaults", "account", "voice", "developerApi"] });
      if (localStorage.getItem(key) !== value) {
        localStorage.setItem(key, value);
        window.dispatchEvent(new StorageEvent("storage", { key, newValue: value }));
      }
      return true;
    }, [], 90_000);
    await page.waitFor("the Chat composer", (selector) => {
      const input = document.querySelector(selector);
      return Boolean(input && !input.disabled && input.placeholder.startsWith("Message "));
    }, [composer], 420_000);
    const profile = join(home, "profiles", "assistant-companion", "config.yaml");
    for (let left = 480; !(existsSync(profile) && /assistant_settings/.test(readFileSync(profile, "utf8"))); left -= 1) {
      assert.ok(left > 0, "the conversation profile was never set up");
      await wait(500);
    }
  } catch (error) {
    if (page) writeFileSync(`${logFile}.png`, await page.screenshot().catch(() => ""));
    await close();
    throw error;
  }

  /** Calls the app the way its settings page and result card do. */
  const invoke = (command, args = {}) => page.evaluate((name, input) => window.__TAURI_INTERNALS__.invoke(name, input), command, args);
  return {
    page, invoke, deviceId, localData, pid: app.pid, close,
    avatar(...args) {
      const child = spawn(join(binaryDir, "avatar.exe"), args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: { ...baseEnv, ASSISTANT_CTL_SOCKET: pipe } });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      return new Promise((resolve) => child.on("exit", (code) => resolve({ code, stdout, stderr })));
    },
    /** Waits for the index or the pictures. Both only move while nobody uses the computer. */
    async settled(what, done, limit = 120_000) {
      for (const started = Date.now(); ; await wait(500)) {
        const state = await invoke("assistant_desktop_files");
        if (done(state)) return state;
        assert.ok(Date.now() - started < limit, `${what} never finished: ${JSON.stringify(state.progress)}. Leave the computer alone while this runs.`);
      }
    },
  };
}
