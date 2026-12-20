#!/usr/bin/env node
/**
 * Forward the Assistant's debug-only iOS loopback endpoint over USB and print
 * its redacted conversation-event cursor. This never opens a LAN listener.
 */
import { execFileSync, spawn } from "node:child_process";

const DEFAULT_DEVICE_PORT = 48_123;
const DEFAULT_LOCAL_PORT = 48_123;

function usage() {
  console.error("Usage: pnpm debug:ios:device -- --udid <device-udid> [--port <local-port>] [--once]");
}

function parseArgs(argv) {
  const options = { udid: undefined, port: DEFAULT_LOCAL_PORT, once: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--") continue;
    if (argument === "--udid") options.udid = argv[++index];
    else if (argument === "--port") options.port = Number(argv[++index]);
    else if (argument === "--once") options.once = true;
    else if (argument === "--help" || argument === "-h") return null;
    else throw new Error(`Unknown argument: ${argument}`);
  }
  if (!options.udid || !/^[A-Za-z0-9-]+$/.test(options.udid)) throw new Error("--udid is required and must be a device UDID");
  if (!Number.isInteger(options.port) || options.port < 1024 || options.port > 65_535) throw new Error("--port must be a usable local TCP port");
  return options;
}

function resolveIproxyUdid(deviceIdentifier) {
  // usbmuxd/iproxy requires Apple's hardware UDID, while devicectl normally
  // displays and accepts a distinct CoreDevice UUID. Accept either so the
  // build/install and debug commands can share the identifier users see.
  if (/^[0-9A-F]{8}-[0-9A-F]{16}$/iu.test(deviceIdentifier)) {
    return deviceIdentifier;
  }
  try {
    const details = execFileSync(
      "xcrun",
      ["devicectl", "device", "info", "details", "--device", deviceIdentifier],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const hardwareUdid = /^\s*• udid:\s*(\S+)\s*$/mu.exec(details)?.[1];
    return hardwareUdid && /^[A-Za-z0-9-]+$/u.test(hardwareUdid)
      ? hardwareUdid
      : deviceIdentifier;
  } catch {
    return deviceIdentifier;
  }
}

function startIproxy({ udid, port }) {
  const iproxyUdid = resolveIproxyUdid(udid);
  const child = spawn(process.env.IPROXY_BIN || "iproxy", ["-u", iproxyUdid, "-s", "127.0.0.1", `${port}:${DEFAULT_DEVICE_PORT}`], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  return child;
}

async function getJson(url) {
  const signal = AbortSignal.timeout(2_000);
  const response = await fetch(url, { signal, headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return response.json();
}

async function waitForHealth(port, proxy) {
  let lastError;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (proxy.exitCode !== null) throw new Error(`iproxy exited with status ${proxy.exitCode}`);
    try { return await getJson(`http://127.0.0.1:${port}/health`); }
    catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error(`The Assistant iOS debug endpoint did not answer. Install and launch the debug build first (${lastError instanceof Error ? lastError.message : String(lastError)}).`);
}

async function run() {
  let options;
  try { options = parseArgs(process.argv.slice(2)); }
  catch (error) { console.error(error.message); usage(); process.exitCode = 2; return; }
  if (!options) { usage(); return; }

  const proxy = startIproxy(options);
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (proxy.exitCode === null) proxy.kill("SIGTERM");
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const health = await waitForHealth(options.port, proxy);
    console.log(JSON.stringify({ kind: "ios-device-debug-ready", localUrl: `http://127.0.0.1:${options.port}`, ...health }));
    let cursor = 0;
    do {
      try {
        const currentHealth = await getJson(`http://127.0.0.1:${options.port}/health`);
        const latestCursor = Number(currentHealth.latestCursor ?? 0);
        if (latestCursor < cursor) {
          console.log(JSON.stringify({
            kind: "ios-device-debug-process-restarted",
            previousCursor: cursor,
            latestCursor,
          }));
          cursor = 0;
        }
        const result = await getJson(`http://127.0.0.1:${options.port}/v1/events?after=${cursor}&limit=100`);
        for (const event of result.events ?? []) console.log(JSON.stringify(event));
        cursor = Number(result.nextCursor ?? cursor);
      } catch (error) {
        if (options.once || proxy.exitCode !== null) throw error;
        console.error(JSON.stringify({
          kind: "ios-device-debug-retrying",
          afterCursor: cursor,
          reason: error instanceof Error ? error.message : String(error),
        }));
      }
      if (!options.once) await new Promise((resolve) => setTimeout(resolve, 500));
    } while (!options.once && !stopping);
  } finally {
    stop();
  }
}

void run();
