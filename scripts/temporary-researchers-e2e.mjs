import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync, copyFileSync, utimesSync, existsSync, createWriteStream, unlinkSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { connectWebview } from "./lib/webview-cdp.mjs";
import { checkComposer } from "./lib/composer-e2e.mjs";
import { startScriptedModelServer, SCRIPTED_MODEL, messageText } from "./lib/scripted-model-server.mjs";
import { stopOwnedNativeProcess } from "./lib/native-process-group.mjs";
import { botWorkersModel, runBotWorkers } from "./lib/bot-workers-scenario.mjs";

assert.equal(process.platform, "win32", "The local Avatar scenario drives Windows WebView2.");
const root = fileURLToPath(new URL("../", import.meta.url));
const runId = randomBytes(6).toString("hex");
const identifier = `app.openrtc.avatar.researchers-${runId}`;
const artifacts = join(tmpdir(), identifier);
const home = join(process.env.APPDATA, identifier, "hermes", "home");
const local = join(process.env.LOCALAPPDATA, identifier);
const workspace = join(artifacts, "workspace");
const topics = ["TOPIC-A", "TOPIC-B", "TOPIC-C"];
const stockBot = process.argv.includes("--stock-bot");
const reportRun = process.argv.includes("--stock-report");
const lifecycle = process.argv.includes("--process-lifecycle");
assert.ok([stockBot, reportRun, lifecycle, process.argv.includes("--bot-workers")].filter(Boolean).length <= 1, "Run one scenario at a time.");
// Avatar hands work to teammates only through Bot Mode, so that is the default scenario.
const botWorkers = !stockBot && !reportRun && !lifecycle;
const stockReport = "Research found that the sample supports the claim. Would you like more detail?";
const reportDate = new Date().toISOString().slice(0, 10);
const reportName = `${reportDate}-stock-research-${runId}.md`;
const reportText = "# Stock Research findings\n\nThe sample supports the claim.\n";
const documents = spawnSync("powershell.exe", ["-NoProfile", "-Command",
  "[Environment]::GetFolderPath('MyDocuments')"], { encoding: "utf8" });
const reportPath = join(documents.stdout.trim(), "Avatar", "Reports", reportName);
const briefReply = "Yes, the sample supports the claim.";
const detailedReply = [
  "The sample supports the claim in a limited way.",
  "It measures the outcome in one environment.",
  "The result is consistent with the expected direction.",
  "The sample is too narrow to establish generality.",
  "Additional trials would establish how sensitive the result is to setup.",
].join(" ");
const roundTripReply = "Conversation received the stock Research finding.";
const smallModel = "avatar-e2e-small";
const largeModel = "avatar-e2e-large";
const avatarRequest = "Use Orchestrator for STOCK-REQUEST";
const lateResult = "LATE-RESULT: Research found the TOPIC-A finding.";
// Wording the model must receive.
const handoff = "use message_agent(target=<handle>, message=...) with the best matching teammate (@researcher, @builder or @orchestrator) to hand it over.";
const keepReportLine = 'When a result has a standalone "Report: <absolute path>" line, copy that line verbatim on its own line in what you send back. ';
const titleReply = "Session title set: Bot Chat";
const composer = 'textarea[aria-label="Message to Avatar"]';
const links = "button[data-worker-thread]";
const output = createWriteStream(join(tmpdir(), `${identifier}.log`));
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(ASSISTANT|VITE|OPENRTC|HERMES|OPENAI|ANTHROPIC|OPENROUTER|OLLAMA|FABRIC)_/i.test(name)));
mkdirSync(workspace, { recursive: true });
mkdirSync(home, { recursive: true });
mkdirSync(local, { recursive: true });
const bot = botWorkers ? botWorkersModel(workspace) : undefined;
const installed = join(process.env.APPDATA, "app.openrtc.avatar.desktop", "hermes");
const release = JSON.parse(readFileSync(join(installed, "home", "managed-release.json"), "utf8"));
assert.equal(release.version, "1.0.0");
const hermes = process.env.ASSISTANT_E2E_HERMES_EXECUTABLE
  ?? join(installed, "releases", release.install_id, `hermes-agent-${release.version}`, "venv", "Scripts", "hermes.exe");
assert.ok(existsSync(hermes), "Install managed Hermes 1.0.0 before running this scenario.");
const binaryDir = join(root, "apps", "desktop", "src-tauri", "target", "debug");
const executable = join(binaryDir, `temporary_researchers_host-${runId}.exe`);
if (!process.argv.includes("--skip-build")) {
  for (const command of [
    ["pnpm", ["--filter", "@assistant/desktop", "run", "build"]],
    ["cargo", ["build", "--manifest-path", "apps/desktop/src-tauri/Cargo.toml", "--features", "custom-protocol", "--example", "temporary_researchers_host"]],
  ]) {
    const build = spawnSync(...command, { cwd: root, shell: command[0] === "pnpm", stdio: "inherit",
      env: { ...env, VITE_ASSISTANT_MANAGED_SETUP_VERSION: "1", ASSISTANT_HERMES_NATIVE_HARNESS_VERSION: "1" } });
    assert.equal(build.status, 0, "Local Avatar build failed.");
  }
}
copyFileSync(join(binaryDir, "examples", "temporary_researchers_host.exe"), executable);
writeFileSync(`${executable}.manifest`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0"><dependency>
<dependentAssembly><assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0"
processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*"/></dependentAssembly>
</dependency></assembly>`);
utimesSync(executable, new Date(), new Date());

let app;
let gateway;
let page;
let markMidReply;
const midReply = new Promise(resolve => { markMidReply = resolve; });
const model = await startScriptedModelServer({
  models: [SCRIPTED_MODEL, smallModel, largeModel],
  onRequest: stockBot || reportRun || botWorkers ? ({ index, body, reply }) => output.write(`[scripted-model] ${index} ${body.model} ${
    JSON.stringify(messageText(body.messages?.findLast(message => message.role === "user")).slice(0, 300))} -> ${
    reply.toolCalls?.map(call => call.name).join(", ") ?? JSON.stringify(String(reply.content).slice(0, 80))}\n`) : undefined,
  async respond(body) {
    const messages = body.messages ?? [];
    const index = messages.findLastIndex(message => message.role === "user");
    const user = messageText(messages[index]);
    const tools = new Set((body.tools ?? []).map(tool => tool.function.name));
    if (tools.has("assistant_compatibility_probe")) {
      return { toolCalls: [{ name: "assistant_compatibility_probe", arguments: { value: "OK" } }] };
    }
    if (bot) {
      const reply = bot.respond({ messages, user, tools,
        previous: messages.slice(index + 1).findLast(message => message.role === "tool") });
      if (reply) return reply;
    }
    const lifecycleProbe = lifecycle && /LIFECYCLE-\d+/.exec(user)?.[0];
    if (lifecycleProbe) return { content: `REPLY-${lifecycleProbe}` };
    // Never answered: the app is killed while this reply is still in progress.
    if (lifecycle && user.includes("MID-REPLY")) {
      markMidReply();
      return { hold: new Promise(() => {}), content: "never sent" };
    }
    const previous = messages.slice(index + 1).findLast(message => message.role === "tool");
    const allText = messages.map(messageText).join("\n");
    const topic = topics.find(value => user.includes(value));
    if (reportRun && tools.has("message_agent")) {
      if (user.includes("FINDING-TOPIC-A")) return { content: `${stockReport}\n\nReport: ${reportPath}` };
      if (user.includes("BRIEF-CHECK") || user.includes("DEPTH-CHECK")) {
        return { content: user.includes("BRIEF-CHECK") ? briefReply : detailedReply };
      }
      if (user.includes("Use the Research bot for STOCK-REQUEST")) {
        if (previous) return { content: "Research is working on the request." };
        return { toolCalls: [{ name: "message_agent", arguments: {
          target: "researcher", message: "Research TOPIC-A. Save the Markdown report and return the finding and path.",
        } }] };
      }
    }
    if (stockBot && tools.has("message_agent")) {
      // Avatar: Orchestrator's late result arrives as a teammate message.
      if (user.startsWith("Message from") && user.includes(lateResult)) {
        return { content: `${roundTripReply}\n\nReport: ${reportPath}` };
      }
      // Orchestrator: woken by Avatar's answer to that message.
      if (user.includes(roundTripReply)) return { content: "Avatar has the result." };
      // Orchestrator: woken by Research's reply after it already answered Avatar.
      if (user.includes("FINDING-TOPIC-A")) {
        if (previous) return { content: "Sent Avatar the result." };
        return { toolCalls: [{ name: "message_agent", arguments: {
          target: "assistant-companion", message: `${lateResult}\n\nReport: ${reportPath}`,
        } }] };
      }
      if (user.includes("ORCHESTRATE STOCK-REQUEST")) {
        if (previous) return { content: "Research is working on the request." };
        return { toolCalls: [{ name: "message_agent", arguments: {
          target: "researcher", message: "Research TOPIC-A and return the finding.",
        } }] };
      }
      if (user.includes(avatarRequest)) {
        if (previous) return { content: "Orchestrator is working on the request." };
        return { toolCalls: [{ name: "message_agent", arguments: {
          target: "orchestrator", message: "ORCHESTRATE STOCK-REQUEST: ask Research for TOPIC-A.",
        } }] };
      }
    }
    if (topic && tools.has("read_file")) {
      if (previous && (reportRun || stockBot) && tools.has("write_file")) {
        if (!messages.slice(index + 1).some(message => message.tool_calls?.some(call => call.function?.name === "write_file"))) {
          return { toolCalls: [{ name: "write_file", arguments: { path: reportPath, content: reportText } }] };
        }
        return { content: `FINDING-${topic}\n\nReport: ${reportPath}` };
      }
      if (previous) return { content: `FINDING-${topic}` };
      return { toolCalls: [{ name: "read_file", arguments: { path: join(workspace, `${topic}.md`) } }] };
    }
    return { content: user.includes("AVATAR_READY") ? "AVATAR_READY" : "OK" };
  },
});
for (const topic of topics) writeFileSync(join(workspace, `${topic}.md`), `SOURCE-${topic}`);
const appData = join(process.env.APPDATA, identifier);
mkdirSync(join(appData, "runtime-installations"), { recursive: true });
writeFileSync(join(appData, "runtime-installations", "hermes.json"),
  JSON.stringify({ version: 1, selection: { ownership: "existing", executable: hermes } }));
writeFileSync(join(appData, "avatar-mode.json"), JSON.stringify({ version: 1, enabled: true }));
const modelConfig = `model:\n  default: ${smallModel}\n  provider: custom:e2e\n  base_url: ${model.baseUrl}\n  context_length: 131072\ncustom_providers:\n  - name: e2e\n    base_url: ${model.baseUrl}\n    api_key: e2e-test-key\n    models: [${smallModel}, ${largeModel}]\n`;
writeFileSync(join(home, "config.yaml"), stockBot ? modelConfig
  : `model:\n  default: ${SCRIPTED_MODEL}\n  provider: custom\n  base_url: ${model.baseUrl}\n  context_length: 131072\n`);
console.log(`[temporary-researchers] isolated data ${appData}, log ${output.path}`);

async function waitForLocalSetup(predicate, description) {
  const end = Date.now() + 240_000;
  while (Date.now() < end) {
    if (await predicate()) return;
    if (app?.exitCode !== null) throw new Error("The isolated Avatar process exited during setup.");
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

async function startGateway() {
  const adapter = join(home, "plugins", "assistant-native-conversation", "dashboard", "api.py");
  await waitForLocalSetup(() => existsSync(adapter), "the app to install its native Hermes adapter");
  gateway = spawn(hermes, ["--profile", "default", "gateway", "run", "--quiet"], {
    cwd: workspace, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    env: { ...env, HERMES_HOME: home, ASSISTANT_HERMES_ROOT: home, HERMES_DESKTOP: "1",
      ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION: "1", ASSISTANT_HERMES_NATIVE_HANDOFF_VERSION: "1",
      ASSISTANT_HERMES_NATIVE_GOALS_VERSION: "1" },
  });
  gateway.stdout.pipe(output, { end: false });
  gateway.stderr.pipe(output, { end: false });
}

async function listenOnFreePort(server) {
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

const httpReservation = createServer();
const proxyReservation = createServer();
const fabricHttpPort = await listenOnFreePort(httpReservation);
const fabricProxyPort = await listenOnFreePort(proxyReservation);
await Promise.all([httpReservation, proxyReservation].map(server => new Promise(resolve => server.close(resolve))));

// Tauri commands are HTTP requests to ipc.localhost, so the DevTools network log records the real call and its result.
const reportCalls = [];
async function recordReportCalls(webview) {
  const pending = new Map();
  webview.socket.addEventListener("message", event => {
    const { method, params } = JSON.parse(event.data);
    if (method === "Network.requestWillBeSent" && params.request.method === "POST") {
      const command = /\/(assistant_desktop_(?:open|read)_report)$/.exec(params.request.url)?.[1];
      if (!command) return;
      const call = { command, body: params.request.postData ?? "" };
      pending.set(params.requestId, call);
      reportCalls.push(call);
    } else if (method === "Network.responseReceived" && pending.has(params.requestId)) {
      pending.get(params.requestId).result = new Headers(params.response.headers).get("tauri-response");
    }
  });
  await webview.send("Network.enable");
}

async function reportCallResult(command, assetId, from = 0) {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    const call = reportCalls.slice(from).find(item => item.command === command && item.body.includes(assetId) && item.result);
    if (call) return call.result;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`The app never finished ${command} for the report.`);
}

// Windows shows this picker when Markdown has no default app. Only pickers opened by this run are closed.
function openWithPickers() {
  const listed = spawnSync("tasklist.exe", ["/FI", "IMAGENAME eq OpenWith.exe", "/FO", "CSV", "/NH"], { encoding: "utf8" });
  return [...listed.stdout.matchAll(/^"OpenWith\.exe","(\d+)"/gm)].map(match => match[1]);
}

let debugPort;

async function connectChat() {
  page = await connectWebview(debugPort, { onConsole: message => output.write(`${message}\n`) });
  await recordReportCalls(page);
  // Setup finishes inside the first-run walkthrough. It is covered elsewhere, so close it as Finish does.
  await page.waitFor("the app page to close its walkthrough", () => {
    if (!document.querySelector("main#app")?.childElementCount) return false;
    const key = "assistant.desktop.onboarding.v1";
    const value = JSON.stringify({ version: 1, completed: true,
      completedSteps: ["install", "models", "defaults", "account", "voice", "developerApi"] });
    if (localStorage.getItem(key) !== value) {
      localStorage.setItem(key, value);
      window.dispatchEvent(new StorageEvent("storage", { key, newValue: value }));
    }
    return true;
  }, [], 90_000);
  await page.waitFor("the signed-out Chat composer", selector => {
    const input = document.querySelector(selector);
    return Boolean(input && !input.disabled && input.placeholder.startsWith("Message "));
  }, [composer], 420_000);
}

async function launch() {
  const tcp = createServer();
  const port = debugPort = await listenOnFreePort(tcp);
  await new Promise(resolve => tcp.close(resolve));
  app = spawn(executable, [], { cwd: workspace, stdio: ["ignore", "pipe", "pipe"],
    env: { ...env, AVATAR_RESEARCHERS_TEST_RUN: runId, ASSISTANT_HERMES_WORKSPACE_DIR: workspace,
      AVATAR_RESEARCHERS_FABRIC_HTTP_PORT: String(fabricHttpPort),
      AVATAR_RESEARCHERS_FABRIC_PROXY_PORT: String(fabricProxyPort),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` } });
  app.stdout.pipe(output, { end: false });
  app.stderr.pipe(output, { end: false });
  // The lifecycle scenario counts survivors, so every Hermes process in it must be the app's own.
  if (!lifecycle && !botWorkers) await startGateway();
  await connectChat();
  const conversationConfig = join(home, "profiles", "assistant-companion", "config.yaml");
  await waitForLocalSetup(() => {
    const config = existsSync(conversationConfig) ? readFileSync(conversationConfig, "utf8") : "";
    return /^ *- name: researcher\s*$/m.test(config) && /^ *- name: orchestrator\s*$/m.test(config);
  }, "the synced teammate routes");
}

function closeNativeLogs(child) {
  child?.stdout.destroy();
  child?.stderr.destroy();
}

// Closing the app can leave its Hermes servers and a detached gateway running.
// Hermes records their PIDs in this run's home: stop those trees, then report survivors.
function stopOrphans() {
  const recorded = ["spawn-ledger.json", "gateway.pid"].flatMap(name => {
    try {
      return [JSON.parse(readFileSync(join(home, name), "utf8"))].flat().map(entry => entry.pid);
    } catch {
      return [];
    }
  }).filter(Number.isSafeInteger);
  if (!recorded.length) return;
  const script = `
    foreach ($id in @(${recorded.join(",")})) {
      $p = Get-CimInstance Win32_Process -Filter "ProcessId=$id"
      if (-not $p -or $p.Name -notmatch '^(hermes|python)') { continue }
      while ($up = Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ParentProcessId)" |
        Where-Object { $_.Name -match '^(hermes|python)' -and $_.CreationDate -le $p.CreationDate }) { $p = $up }
      taskkill /F /T /PID $p.ProcessId | Out-Null
    }
    Start-Sleep -Seconds 1
    Get-Process -Id @(${recorded.join(",")}) -ErrorAction SilentlyContinue |
      Where-Object Name -match '^(hermes|python)' | ForEach-Object Id`;
  const left = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" }).stdout.trim();
  console.log(left
    ? `[temporary-researchers] Hermes processes still running: ${left.replace(/\s+/g, " ")}`
    : "[temporary-researchers] this run's app and Hermes processes have exited");
}

function stopGateway() {
  if (gateway?.pid && gateway.exitCode === null && gateway.signalCode === null) {
    spawnSync("taskkill", ["/F", "/T", "/PID", String(gateway.pid)], { stdio: "ignore" });
  }
  closeNativeLogs(gateway);
}

async function restart(force = false) {
  if (force) {
    spawnSync("taskkill", ["/F", "/T", "/PID", String(app.pid)], { stdio: "ignore" });
  } else {
    spawnSync("taskkill", ["/PID", String(app.pid)], { stdio: "ignore" });
    await new Promise(resolve => {
      if (app.exitCode !== null || app.signalCode !== null) return resolve();
      const timer = setTimeout(resolve, 5000);
      app.once("exit", () => { clearTimeout(timer); resolve(); });
    });
  }
  page.close();
  stopGateway();
  await stopOwnedNativeProcess(app);
  closeNativeLogs(app);
  page = undefined;
  app = undefined;
  await launch();
}

async function listed() {
  return page.evaluate(selector => [...document.querySelectorAll(selector)].map(button => ({
    id: button.dataset.workerThread, label: button.getAttribute("aria-label"),
  })), links);
}

async function checkWorker(topic, id) {
  const selection = `button[data-worker-thread="${id}"]`;
  await page.pressControl(new RegExp(topic), { selector: selection });
  const section = 'section[aria-label^="Research thread:"]';
  await page.waitFor(`worker result ${topic}`, (selector, result) =>
    document.querySelector(selector)?.innerText.includes(result), [section, `FINDING-${topic}`], reportRun ? 150_000 : undefined);
  await page.waitFor(`visible tool activity ${topic}`, (selector, result) => {
    const thread = document.querySelector(selector);
    if (thread?.innerText.includes(result)) return true;
    // The stock receipt and its durable tools can render in separate commits.
    thread?.querySelector('[role=article] button[aria-expanded=false]')?.click();
    return false;
  }, [section, `SOURCE-${topic}`]);
  await page.pressControl(/^Back to conversation$/);
  await page.waitFor("the Conversation after closing the worker", selector =>
    !document.querySelector(selector), [section]);
}

// The message to Orchestrator is one centered line where it was sent: no receipt, no inline worker result.
async function checkMarker(name, to) {
  const marker = await page.evaluate(teammate => {
    const [line, extra] = document.querySelectorAll("[data-agent-marker]");
    if (!line || extra) return null;
    const box = line.getBoundingClientRect();
    const parts = [...line.children].map(child => child.getBoundingClientRect());
    const left = parts[0].left - box.left;
    const right = box.right - parts.at(-1).right;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let reply = walker.nextNode();
    while (reply && !reply.textContent.includes(`${teammate} is working`)) reply = walker.nextNode();
    return { text: line.innerText.replace(/\s+/g, " ").trim(), offCenter: Math.abs(left - right),
      beforeReply: Boolean(reply && line.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING),
      page: document.body.innerText };
  }, [to]);
  writeFileSync(join(artifacts, `${name}.png`), await page.screenshot());
  assert.ok(marker, "Exactly one agent message marker must be shown.");
  assert.match(marker.text, new RegExp(`^Messaged ${to}`));
  assert.ok(marker.offCenter <= 2, `The marker is not centered (${marker.offCenter}px).`);
  assert.ok(marker.beforeReply, "The marker must come before the reply that followed the call.");
  assert.doesNotMatch(marker.page, /delivery_id|process_id|queued|message_agent|messageAgent|FINDING-TOPIC-A/i);
}

async function assertReplyLength(expected, minimum, maximum) {
  await page.waitFor("the rendered Avatar reply", expected =>
    [...document.querySelectorAll('article:is([aria-label="assistant message"], [aria-label="system message"])')].some(article => article.innerText.includes(expected)), [expected], 90_000);
  const reply = await page.evaluate(expected => {
    const article = [...document.querySelectorAll('article:is([aria-label="assistant message"], [aria-label="system message"])')]
      .find(row => row.innerText.includes(expected));
    return [...(article?.querySelectorAll("p") ?? [])].filter(p => !p.closest("[data-markdown-report]"))
      .map(p => p.innerText).join("\n");
  }, expected);
  const sentences = new Intl.Segmenter("en", { granularity: "sentence" }).segment(reply ?? "");
  assert.ok([...sentences].length >= minimum && [...sentences].length <= maximum, reply);
}

async function shotReport(name) {
  await page.evaluate(file => document.querySelector(`[data-markdown-report="${file}"]`)?.scrollIntoView({ block: "center" }), reportName);
  writeFileSync(join(artifacts, `${name}.png`), await page.screenshot());
}

async function checkReportPreview(shot) {
  const selector = `[data-markdown-report="${reportName}"]`;
  await page.waitFor("the report card's local preview and Open actions", selector => {
    const card = document.querySelector(selector);
    return card?.innerText.includes("Preview") && card.innerText.includes("Open");
  }, [selector], 90_000);
  await page.pressControl(/^Preview$/, { selector: `${selector} button` });
  await page.waitFor("the rendered Markdown heading", selector =>
    [...document.querySelectorAll(`${selector} h1`)].some(heading => heading.innerText === "Stock Research findings"), [selector]);
  await shotReport(shot);
}

async function checkOrchestratorThread(id, name) {
  await page.pressControl(/^Open Orchestrator:/, { selector: `button[data-worker-thread="${id}"]` });
  const section = 'section[aria-label^="Orchestrator thread:"]';
  await page.waitFor("the Orchestrator thread", selector =>
    document.querySelector(selector)?.innerText.includes("Research is working"), [section], 90_000);
  writeFileSync(join(artifacts, `${name}.png`), await page.screenshot());
  await page.pressControl(/^Back to conversation$/);
  await page.waitFor("the Conversation after closing the worker", selector =>
    !document.querySelector(selector), [section]);
}

async function replica(request) {
  return page.evaluate(value => window.__TAURI_INTERNALS__.invoke("assistant_desktop_history_replica", {
    request: value,
  }), request);
}

async function author(streamId, event) {
  const result = await replica({ type: "author", streamId, event });
  assert.equal(result.outcome.outcome, "applied");
}

const authorProfiles = event => author("profiles", event);

// What the model was told carries the handoff and report wording.
function checkInstructions(requests) {
  for (const [agent, found] of Object.entries(stockTurns(requests))) {
    const system = found[0].body.messages.filter(message => message.role === "system").map(messageText).join("\n");
    if (agent === "avatar") assert.ok(system.includes(handoff), "Avatar's handoff instructions must name its teammates.");
    if (agent === "orchestrator") assert.ok(system.includes(keepReportLine.trim()), "Orchestrator must be told to keep the report line.");
  }
}

// Research's report reaches Avatar through Orchestrator as the same card a direct report gets.
async function checkRelayedReports(count, shot) {
  const card = `[data-markdown-report="${reportName}"]`;
  await page.waitFor("the relayed report card", (selector, expected) =>
    document.querySelectorAll(selector).length === expected, [card, count], 90_000);
  const text = await page.text();
  assert.ok(!text.includes(`Report: ${reportPath}`), "The relayed report line must become a card.");
  assert.equal(text.split(roundTripReply).length, count + 1, "Each relayed continuation must appear once.");
  assert.ok(!text.includes(titleReply), "Hermes' title bookkeeping must not appear in the Conversation.");
  assert.equal(readFileSync(reportPath, "utf8").replaceAll("\r\n", "\n"), reportText);
  if (shot) await checkReportPreview(shot);
}

// Earlier versions saved Hermes' answer to the app's title command as a reply. It stays in history, hidden.
async function checkSavedTitleRow() {
  const conversation = { conversationId: "assistant-companion" };
  assert.ok(!JSON.stringify(await replica({ type: "transcript", ...conversation })).includes(titleReply),
    "The title reply must not be saved as a message.");
  const { localDeviceId } = await replica({ type: "status" });
  const nodeId = `hermes-completion:${createHash("sha256").update(runId).digest("hex")}`;
  await author("thread:assistant-companion", {
    kind: "turn", ...conversation, nodeId, parents: await replica({ type: "spine_heads", ...conversation }),
    authorDeviceId: localDeviceId, role: "system",
    authoredHlc: { wallMs: Date.now(), counter: 0, deviceId: localDeviceId },
    executorDeviceId: null, runId: null, expectedExecutorEpoch: null, text: titleReply, admission: "offline",
  });
  await page.send("Page.reload");
  await page.waitFor("the reloaded Conversation", report => document.body.innerText.includes(report), [roundTripReply], 90_000);
  assert.ok(JSON.stringify(await replica({ type: "transcript", ...conversation })).includes(nodeId), "The saved row stays in history.");
  await new Promise(resolve => setTimeout(resolve, 3000));
  assert.ok(!(await page.text()).includes(titleReply), "A saved title row must stay hidden.");
  writeFileSync(join(artifacts, "title-row-hidden.png"), await page.screenshot());
}

// Hermes writes a profile config as block YAML or as JSON, depending on the writer.
function configuredModel(profile) {
  const path = join(home, "profiles", profile, "config.yaml");
  const config = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (config.startsWith("{")) return /^{"model": {"default": "([^"]+)"/.exec(config)?.[1];
  return /^model:\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+default: *(\S+)/m.exec(config)?.[1];
}

async function waitForModels(expected) {
  await waitForLocalSetup(() => Object.entries(expected).every(([profile, name]) => configuredModel(profile) === name),
    `profile models ${JSON.stringify(expected)}`);
}

// Agent turns only: auxiliary requests (titles, compatibility probes) carry no tools.
function turns(requests, text, tool) {
  return requests.filter(({ body }) => (body.tools ?? []).some(item => item.function.name === tool)
    && messageText(body.messages.findLast(message => message.role === "user")).includes(text));
}

function stockTurns(requests) {
  return {
    avatar: turns(requests, avatarRequest, "message_agent"),
    orchestrator: turns(requests, "ORCHESTRATE STOCK-REQUEST", "message_agent"),
    research: turns(requests, "Research TOPIC-A and return the finding", "read_file"),
  };
}

function checkModels(requests, expected) {
  for (const [agent, found] of Object.entries(stockTurns(requests))) {
    assert.ok(found.length, `The ${agent} turn never reached the model.`);
    assert.deepEqual([...new Set(found.map(record => record.body.model))], [expected[agent]], `${agent} model`);
  }
}

// Each Bot Chat's own prompt lists the other three built-in profiles.
function checkRosters(requests) {
  const handles = { avatar: "assistant-companion", orchestrator: "orchestrator", research: "researcher" };
  for (const [agent, found] of Object.entries(stockTurns(requests))) {
    const system = found[0].body.messages.filter(message => message.role === "system").map(messageText).join("\n");
    for (const other of ["assistant-companion", "builder", "researcher", "orchestrator"]) {
      if (other !== handles[agent]) assert.ok(system.includes(`@${other}`), `${agent} does not list @${other}`);
    }
  }
}

// This run's processes: the app by its unique executable name, and every Hermes,
// Python and Fabric process whose command, folder or HERMES_HOME is in its data.
// psutil ships with the installed Hermes runtime.
const processScan = `
import json, os, sys, psutil
needle, run = sys.argv[1].lower(), sys.argv[2]
mine = {os.getpid(), *(p.pid for p in psutil.Process().parents())}
found = []
for p in psutil.process_iter():
    try:
        name = p.name().lower()
        if p.pid in mine:
            continue
        if run in name:
            kind = "app"
        elif name.startswith(("hermes", "python", "fabric")):
            text = [*p.cmdline(), p.environ().get("HERMES_HOME", ""), p.cwd()]
            if needle not in " ".join(text).lower():
                continue
            kind = "managed"
        else:
            continue
        words = " ".join(a for a in p.cmdline()[1:5] if len(a) < 24 and "\\\\" not in a)
        found.append({"pid": p.pid, "created": p.create_time(), "kind": kind, "name": name, "words": words})
    except psutil.Error:
        pass
print(json.dumps(found))
`;

function scan() {
  const run = spawnSync(join(hermes, "..", "python.exe"), ["-I", "-c", processScan, identifier, runId],
    { env, encoding: "utf8", windowsHide: true });
  assert.equal(run.status, 0, `Process scan failed: ${run.stderr}`);
  return JSON.parse(run.stdout);
}

const sameProcess = (a, b) => a.pid === b.pid && a.created === b.created;
const describe = processes => processes.map(p => `${p.pid} ${p.name} ${p.words}`).join("; ") || "none";

async function waitForScan(done) {
  const end = Date.now() + 20_000;
  let found = scan();
  while (!done(found) && Date.now() < end) {
    await new Promise(resolve => setTimeout(resolve, 500));
    found = scan();
  }
  return found;
}

const problems = [];

// A relaunch can check readiness again after the composer first looks ready. That holds Send, not the keyboard: what
// is typed meanwhile stays in the box, and Enter sends it once the app is ready.
const readiness = () => page.evaluate(selector => {
  const input = document.querySelector(selector);
  return { value: input.value, disabled: input.disabled, ready: input.placeholder.startsWith("Message ") };
}, composer);

// The app shows that check only when a launch's quick one fails, so take that path with the app's own setup command.
async function recheckReadiness() {
  const receipt = join(appData, "setup-v1.json");
  const end = Date.now() + 240_000;
  while (true) {
    // The launch's own setup holds the setup owner until it finishes, and a request made meanwhile does nothing.
    writeFileSync(receipt, JSON.stringify({ ...JSON.parse(readFileSync(receipt, "utf8")), stage: "components", state: "idle" }));
    await page.evaluate(() => { void window.__TAURI_INTERNALS__.invoke("assistant_desktop_setup_prepare", {})
      .catch(error => console.error(`setup prepare: ${error}`)); });
    const started = await page.waitFor("the readiness re-check", selector =>
      document.querySelector(selector)?.placeholder.startsWith("Starting Avatar"), [composer], 3_000)
      .then(() => true, () => false);
    if (started) return;
    assert.ok(Date.now() < end, "The readiness re-check never started.");
  }
}

async function chat(label, { recheck = false } = {}) {
  const text = `Reply to ${label}`;
  if (recheck) await recheckReadiness();
  await page.type(composer, text, { submit: true });
  if (recheck) {
    const during = await readiness();
    console.log(`[process-lifecycle] ${label} typed during a readiness re-check: ${JSON.stringify(during)}`);
    assert.ok(!during.ready, "The re-check ended before the message was typed.");
    assert.equal(during.value, text, "Text typed during a readiness re-check must stay in the composer.");
  }
  const end = Date.now() + 240_000;
  while (true) {
    // Accepted text leaves the box and shows in the thread; until then it must still be in the box.
    const box = await page.evaluate((selector, wanted) => {
      const input = document.querySelector(selector);
      return { value: input.value, ready: input.placeholder.startsWith("Message "),
        shown: document.body.innerText.includes(wanted) };
    }, composer, text);
    if (box.value === "" && box.shown) break;
    assert.ok(box.value === text || box.value === "", `The composer changed ${label} to ${JSON.stringify(box.value)}.`);
    assert.ok(Date.now() < end, `${label} was never accepted; composer ${JSON.stringify(box)}`);
    if (box.value === text && box.ready) await page.type(composer, text, { submit: true });
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
  await page.waitFor(`the reply to ${label}`, reply => document.body.innerText.includes(reply)
    && !document.querySelector('button[aria-label="Stop response"]'), [`REPLY-${label}`], 120_000);
  console.log(`[process-lifecycle] Chat answered ${label}`);
}

// Task Manager "End task": only the app process is terminated.
async function killHard(pid, when) {
  const before = scan().filter(p => p.kind === "managed");
  console.log(`[process-lifecycle] managed processes before ${when}: ${describe(before)}`);
  assert.ok(before.some(p => p.words.includes("serve")), "Hermes serve must be running before the app is killed.");
  assert.ok(before.some(p => p.name.startsWith("fabric")), "Fabric must be running before the app is killed.");
  page.close();
  spawnSync("taskkill", ["/F", "/PID", String(pid)], { stdio: "ignore" });
  const left = await waitForScan(found => !found.length);
  console.log(`[process-lifecycle] survivors after ${when}: ${describe(left)}`);
  if (left.length) problems.push(`${left.length} processes survived ${when}: ${describe(left)}`);
}

// The app's own quit path: it runs its Exit handler, then starts again on the same data.
async function quitAndRelaunch(pid, when) {
  const before = scan().filter(p => p.kind === "managed");
  await page.evaluate(() => { setTimeout(() => window.__TAURI_INTERNALS__.invoke("plugin:process|restart"), 50); });
  page.close();
  const found = await waitForScan(list => list.some(p => p.kind === "app" && p.pid !== pid)
    && !list.some(p => p.pid === pid));
  const next = found.find(p => p.kind === "app" && p.pid !== pid);
  assert.ok(next && !found.some(p => p.pid === pid), `The app did not relaunch itself after ${when}.`);
  const left = (await waitForScan(list => !list.some(p => before.some(old => sameProcess(old, p)))))
    .filter(p => before.some(old => sameProcess(old, p)));
  console.log(`[process-lifecycle] quit ${when}: app ${pid} -> ${next.pid}, old processes left: ${describe(left)}`);
  if (left.length) problems.push(`${left.length} processes survived quit ${when}: ${describe(left)}`);
  await connectChat();
  return next.pid;
}

try {
  await launch();
  console.log("[temporary-researchers] signed-out Chat is ready");
  if (lifecycle) {
    await chat("LIFECYCLE-0");
    await page.type(composer, "Hold MID-REPLY", { submit: true });
    let midReplyTimeout;
    await Promise.race([midReply, new Promise((_, reject) => {
      midReplyTimeout = setTimeout(() => reject(new Error("The held reply never reached the model.")), 60_000);
    })]);
    clearTimeout(midReplyTimeout);
    await killHard(app.pid, "a hard kill in the middle of a reply");
    await stopOwnedNativeProcess(app);
    closeNativeLogs(app);
    await launch();
    let pid = app.pid;
    await chat("LIFECYCLE-1", { recheck: true });
    for (const round of [1, 2, 3]) {
      pid = await quitAndRelaunch(pid, `#${round}`);
      await chat(`LIFECYCLE-${round + 1}`);
    }
    await killHard(pid, "a hard kill of the relaunched app");
    assert.deepEqual(problems, [], "The app left processes behind.");
    console.log("[process-lifecycle] no process survived a kill or quit; Chat answered after three relaunches");
  } else {
  if (botWorkers) {
    await runBotWorkers(bot, { page: () => page, restart, listed, artifacts, composer, links,
      until: async (description, predicate) => { await waitForLocalSetup(predicate, description); return predicate(); } });
  } else {
  console.log(`[temporary-researchers] composer pill, wrap, limit and send verified: ${await checkComposer(page, join(artifacts, "composer"))}`);
  if (stockBot || reportRun) {
    assert.equal(documents.status, 0);
    assert.ok(documents.stdout.trim(), "Windows Documents could not be resolved.");
  }
  if (stockBot) {
    // The scenario restarts the app next. A first turn killed mid-flight leaves a session Hermes cannot load.
    await waitForLocalSetup(() => turns(model.requests, "Please compare the three options", "message_agent").length > 0,
      "the composer message's model turn");
    await page.waitFor("the composer message's reply", () => /^OK$/m.test(document.body.innerText)
      && !document.querySelector('button[aria-label="Stop response"]'), [], 120_000);
    for (const [configId, name, selectedModel] of [["default", "Default", smallModel], ["performance", "Performance", largeModel]]) {
      await authorProfiles({ kind: "model_config_put", configId, name, entries: [{ kind: "cloud", provider: "e2e", model: selectedModel }] });
    }
    await restart();
    await waitForModels({ "assistant-companion": smallModel, orchestrator: largeModel, researcher: largeModel, builder: largeModel });
    const first = model.requests.length;
    await page.type(composer, avatarRequest, { submit: true });
    await page.waitFor("the stock Orchestrator worker link", selector =>
      Boolean(document.querySelector(`${selector}[aria-label^="Open Orchestrator:"]`)), [links], 120_000);
    const [worker] = await listed();
    assert.ok(worker?.id);
    await page.waitFor("the stock Conversation continuation", report =>
      document.body.innerText.includes(report), [roundTripReply], 180_000);
    await checkMarker("marker", "Orchestrator");
    checkModels(model.requests.slice(first), { avatar: smallModel, orchestrator: largeModel, research: largeModel });
    checkRosters(model.requests.slice(first));
    checkInstructions(model.requests.slice(first));
    await checkRelayedReports(1, "relayed-report");
    await checkOrchestratorThread(worker.id, "orchestrator-thread");
    await restart();
    await page.waitFor("the restored stock worker", selector => document.querySelectorAll(selector).length === 1, [links], 120_000);
    assert.equal((await listed())[0].id, worker.id);
    await page.waitFor("the restored stock Conversation continuation", report =>
      document.body.innerText.includes(report), [roundTripReply], 30_000);
    assert.equal((await page.text()).split(roundTripReply).length, 2, "The stock continuation must appear once after restart.");
    await checkMarker("marker-restored", "Orchestrator");
    await checkOrchestratorThread(worker.id, "orchestrator-thread-restored");
    await checkRelayedReports(1, "relayed-report-restored");
    console.log("[temporary-researchers] Avatar to Orchestrator to Research round trip verified, also after restart");
    console.log("[temporary-researchers] relayed report card and current handoff instructions verified");
    await checkSavedTitleRow();
    console.log("[temporary-researchers] no Session title set row, including one saved by an earlier version");

    await authorProfiles({ kind: "model_config_removed", configId: "performance" });
    await restart();
    await waitForModels({ "assistant-companion": smallModel, orchestrator: smallModel, researcher: smallModel, builder: smallModel });
    const second = model.requests.length;
    // Hermes will not overwrite a file this task has not read, so Research writes the report afresh.
    unlinkSync(reportPath);
    await page.type(composer, avatarRequest, { submit: true });
    await page.waitFor("the fallback continuation", report =>
      document.body.innerText.split(report).length >= 3, [roundTripReply], 180_000);
    checkModels(model.requests.slice(second), { avatar: smallModel, orchestrator: smallModel, research: smallModel });
    await checkRelayedReports(2);
    console.log("[temporary-researchers] without a performance config every profile uses the default model");
  } else if (reportRun) {
    await page.type(composer, "BRIEF-CHECK: Does the sample support the claim?", { submit: true });
    await assertReplyLength(briefReply, 1, 3);
    writeFileSync(join(artifacts, "reply-brief.png"), await page.screenshot());
    await page.type(composer, "DEPTH-CHECK: Explain the evidence and limitations in depth.", { submit: true });
    await assertReplyLength(detailedReply, 4, Infinity);
    writeFileSync(join(artifacts, "reply-depth.png"), await page.screenshot());
    await page.type(composer, "Use the Research bot for STOCK-REQUEST", { submit: true });
    await page.waitFor("the stock Research worker link", selector =>
      Boolean(document.querySelector(`${selector}[aria-label^="Open Research:"]`)), [links], 120_000);
    const [worker] = await listed();
    assert.ok(worker?.id);
    await checkWorker(topics[0], worker.id);
    await page.waitFor("the stock Conversation continuation", report =>
      document.body.innerText.includes(report), [stockReport], 120_000);
    await checkMarker("marker", "Research");
    await assertReplyLength(stockReport, 1, 3);
    assert.equal(readFileSync(reportPath, "utf8").replaceAll("\r\n", "\n"), reportText);
    assert.ok(!(await page.text()).includes(`Report: ${reportPath}`), "The report line must become a card.");
    await checkReportPreview("report-preview");
    const card = `[data-markdown-report="${reportName}"]`;
    const assetId = createHash("sha256").update(readFileSync(reportPath)).digest("hex");
    const pickers = openWithPickers();
    const beforeOpen = reportCalls.length;
    const closePickers = () => {
      for (const pid of openWithPickers().filter(pid => !pickers.includes(pid))) {
        console.log("[temporary-researchers] closing the Windows app picker this run opened");
        spawnSync("taskkill", ["/F", "/PID", pid], { stdio: "ignore" });
      }
    };
    await page.pressControl(/^Open$/, { selector: `${card} button` });
    // Without a default Markdown app, the opener only returns once the Windows picker closes.
    const dismissing = setInterval(closePickers, 8000);
    try {
      assert.equal(await reportCallResult("assistant_desktop_open_report", assetId, beforeOpen), "ok",
        "The OS opener must accept the saved report.");
    } finally {
      clearInterval(dismissing);
    }
    await page.waitFor("the Open control after the native opener returned", selector => {
      const report = document.querySelector(selector);
      if (report?.querySelector('[role="alert"]')) return false;
      return [...(report?.querySelectorAll("button") ?? [])].some(button => button.innerText === "Open" && !button.disabled);
    }, [card], 15_000);
    await new Promise(resolve => setTimeout(resolve, 3000));
    closePickers();
    await restart();
    await page.waitFor("the restored stock worker", selector => document.querySelectorAll(selector).length === 1, [links], 120_000);
    assert.equal((await listed())[0].id, worker.id);
    await checkWorker(topics[0], worker.id);
    await page.waitFor("the restored stock Conversation continuation", report =>
      document.body.innerText.includes(report), [stockReport], 30_000);
    assert.equal((await page.text()).split(stockReport).length, 2, "The stock continuation must appear once after restart.");
    await checkMarker("marker-restored", "Research");
    console.log("[temporary-researchers] stock agent marker, worker tool history and continuation verified after restart");
    await checkReportPreview("report-restored");
    // A paired computer holds the replicated message and reference but never these bytes.
    unlinkSync(reportPath);
    unlinkSync(join(local, "tool-result-reports", `${assetId}.md`));
    const beforeMissing = reportCalls.length;
    // Reloading the webview rebuilds the transcript from the replicated store and remounts the card.
    await page.send("Page.reload");
    assert.equal(await reportCallResult("assistant_desktop_read_report", assetId, beforeMissing), "error");
    await page.waitFor("the replicated report card without local bytes", (selector, report) =>
      Boolean(document.querySelector(selector)) && document.body.innerText.includes(report), [card, stockReport], 90_000);
    await new Promise(resolve => setTimeout(resolve, 3000));
    await shotReport("report-missing");
    const missing = await page.evaluate(selector => {
      const report = document.querySelector(selector);
      return { text: report.innerText.trim(), buttons: report.querySelectorAll("button").length };
    }, card);
    assert.deepEqual(missing, { text: reportName, buttons: 0 }, "A missing report keeps its name and offers no actions.");
    assert.equal((await page.text()).split(stockReport).length, 2, "The replicated summary must still appear once.");
    console.log("[temporary-researchers] stock worker, reply lengths, report preview, restart, and missing-local-file projection verified");
  }
  }
  }
} catch (error) {
  if (problems.length) console.log(`[process-lifecycle] also: ${problems.join(" | ")}`);
  if (page) {
    const screenshot = await page.screenshot().catch(() => undefined);
    if (screenshot) writeFileSync(join(artifacts, "failure.png"), screenshot);
  }
  throw error;
} finally {
  page?.close();
  if (app && app.exitCode === null && app.signalCode === null) {
    spawnSync("taskkill", ["/F", "/T", "/PID", String(app.pid)], { stdio: "ignore" });
    await stopOwnedNativeProcess(app);
  }
  closeNativeLogs(app);
  stopGateway();
  stopOrphans();
  if (lifecycle) {
    // A failed run must not leave its own processes, including a relaunched app.
    for (const left of scan()) spawnSync("taskkill", ["/F", "/T", "/PID", String(left.pid)], { stdio: "ignore" });
    console.log(`[process-lifecycle] after cleanup: ${describe(await waitForScan(found => !found.length))}`);
  }
  await model.close();
  output.end();
  if ((reportRun || stockBot) && existsSync(reportPath)) unlinkSync(reportPath);
}
