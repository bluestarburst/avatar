#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertHostedOpenRtcConsumerEnv } from "./lib/hosted-openrtc-env.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const assistantRoot = resolve(scriptDir, "..");
const workspaceRoot = resolve(assistantRoot, "..");
const openRtcRoot = join(workspaceRoot, "openrtc");
const useWorkspaceOpenRtcContract =
  process.env.ASSISTANT_OPENRTC_WORKSPACE_CONTRACT === "1";
const openRtcPackageRoot = useWorkspaceOpenRtcContract
  ? join(openRtcRoot, "packages/openrtc")
  : join(assistantRoot, "packages/core/node_modules/openrtc");
const openRtcTauriPackageRoot = useWorkspaceOpenRtcContract
  ? join(openRtcRoot, "packages/openrtc-tauri")
  : join(assistantRoot, "packages/core/node_modules/openrtc-tauri");
const FALLBACK_OPENRTC_API_KEY = "pk_test_0000000000000000000000000000000000000000";

const args = new Set(process.argv.slice(2));
const skipBuild = args.has("--skip-build");
const nativeShell = args.has("--native-shell");
const iosBuild = args.has("--ios-build");
const androidBuild = args.has("--android-build");
const targetArg = [...args].find((arg) => arg.startsWith("--target="));
const target = targetArg ? targetArg.split("=")[1] : "all";
const targets = target === "all" ? ["desktop", "mobile"] : [target];
const viteEnv = loadViteEnvFiles("production");

if (!targets.every((entry) => entry === "desktop" || entry === "mobile")) {
  throw new Error(`Unsupported --target value '${target}'. Use desktop, mobile, or all.`);
}

const harnessEnv = {
  ...viteEnv.values,
  ...process.env,
  ASSISTANT_OPENRTC_WORKSPACE_CONTRACT: useWorkspaceOpenRtcContract ? "1" : "0",
};
const detectedAndroidSdk = [
  harnessEnv.ANDROID_HOME,
  harnessEnv.ANDROID_SDK_ROOT,
  join(homedir(), "Library/Android/sdk"),
  "/opt/homebrew/share/android-commandlinetools",
].find((candidate) => candidate && existsSync(candidate));
if (detectedAndroidSdk) {
  harnessEnv.ANDROID_HOME ||= detectedAndroidSdk;
  harnessEnv.ANDROID_SDK_ROOT ||= detectedAndroidSdk;
  const installedNdkRoot = join(detectedAndroidSdk, "ndk");
  if (!harnessEnv.NDK_HOME && existsSync(installedNdkRoot)) {
    const installedNdks = readdirSync(installedNdkRoot)
      .map((name) => join(installedNdkRoot, name))
      .filter((path) => statSync(path).isDirectory())
      .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }));
    if (installedNdks[0]) {
      harnessEnv.NDK_HOME = installedNdks[0];
    }
  }
}
const preferredAndroidJdk = [
  harnessEnv.JAVA_HOME,
  "/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home",
  "/usr/local/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home",
].find((candidate) => candidate && existsSync(candidate));
if (preferredAndroidJdk) {
  harnessEnv.JAVA_HOME = preferredAndroidJdk;
  harnessEnv.PATH = `${join(preferredAndroidJdk, "bin")}:${harnessEnv.PATH ?? ""}`;
}
harnessEnv.VITE_OPENRTC_API_KEY ||= FALLBACK_OPENRTC_API_KEY;
harnessEnv.VITE_OPENRTC_DEVICE_NAME ||= "Build Harness";

const hostedEnv = assertHostedOpenRtcConsumerEnv(harnessEnv, { allowPlaceholder: true });

console.log(`[native-build-e2e] env VITE_OPENRTC_API_KEY=${describeEnvSource("VITE_OPENRTC_API_KEY")}`);
console.log(`[native-build-e2e] OpenRTC key fingerprint=${hostedEnv.publicKeyFingerprint} platform=production-managed`);
console.log(
  `[native-build-e2e] OpenRTC source=${useWorkspaceOpenRtcContract ? "workspace-contract" : "published-registry"}`,
);

if (!skipBuild) {
  if (useWorkspaceOpenRtcContract) {
    await run("pnpm", ["--dir", join(openRtcRoot, "packages/openrtc-tauri"), "run", "build"], {
      cwd: workspaceRoot,
      env: harnessEnv,
    });
  }
  await run("pnpm", ["--dir", assistantRoot, "--filter", "@assistant/core", "run", "build"], {
    cwd: workspaceRoot,
    env: harnessEnv,
  });
  for (const app of targets) {
    await run("pnpm", ["--dir", assistantRoot, "--filter", `@assistant/${app}`, "run", "build"], {
      cwd: workspaceRoot,
      env: harnessEnv,
    });
  }
}

assertOpenRtcPackageDist();
assertOpenRtcTauriDist();
for (const app of targets) {
  assertAppBuild(app);
}

if (nativeShell) {
  for (const app of targets) {
    await run("cargo", ["check", "--manifest-path", join(assistantRoot, `apps/${app}/src-tauri/Cargo.toml`)], {
      cwd: workspaceRoot,
      env: harnessEnv,
    });
  }
}

if (iosBuild) {
  await run("node", [join(assistantRoot, "scripts/prepare-mobile-speech.mjs"), "--ios"], {
    cwd: assistantRoot,
    env: harnessEnv,
  });
  await run("pnpm", [
    "--dir",
    assistantRoot,
    "--filter",
    "@assistant/mobile",
    "exec",
    "tauri",
    "ios",
    "build",
    "--ci",
    "--no-sign",
    "--target",
    "aarch64",
  ], {
    cwd: workspaceRoot,
    env: harnessEnv,
  });
}

if (androidBuild) {
  await run("node", [join(assistantRoot, "scripts/prepare-mobile-speech.mjs"), "--android"], {
    cwd: assistantRoot,
    env: harnessEnv,
  });
  const androidProject = join(
    assistantRoot,
    "apps/mobile/src-tauri/gen/android",
  );
  if (!existsSync(androidProject)) {
    await run("pnpm", [
      "--dir",
      assistantRoot,
      "--filter",
      "@assistant/mobile",
      "exec",
      "tauri",
      "android",
      "init",
      "--ci",
    ], {
      cwd: workspaceRoot,
      env: harnessEnv,
    });
  }
  await run("pnpm", [
    "--dir",
    assistantRoot,
    "--filter",
    "@assistant/mobile",
    "exec",
    "tauri",
    "android",
    "build",
    "--ci",
    "--apk",
    "--target",
    "aarch64",
  ], {
    cwd: workspaceRoot,
    env: harnessEnv,
  });
}

console.log(
  `[native-build-e2e] ok target=${target} skipBuild=${skipBuild} nativeShell=${nativeShell} iosBuild=${iosBuild} androidBuild=${androidBuild}`,
);

function assertOpenRtcPackageDist() {
  const files = readFiles(join(openRtcPackageRoot, "dist"), ".js");
  const bundle = files.map((file) => readFileSync(file, "utf8")).join("\n");
  assertIncludes(bundle, "setAuthContext", "openrtc dist exposes runtime authentication");
  assertIncludes(bundle, "user-scoped", "openrtc dist supports user-scoped discovery");
  assertIncludes(bundle, "app-user-device", "openrtc dist supports owned-device sessions");
  assertIncludes(
    bundle,
    "getManagedNodeId({initializeIfMissing:true})",
    "openrtc dist native start initializes the Rust node",
  );
  assertIncludes(
    bundle,
    "Native runtime started without a node id for the admitted application-stream queue.",
    "openrtc dist rejects native startup without an authoritative Rust node",
  );
  // OpenRTC 2.8.8 projects the single native incoming stream through its
  // runtime broker; older packages used the explicit start command.
  if (!bundle.includes("start_incoming_peer_bi_streams")) {
    assertIncludes(
      bundle,
      "incoming_projected_streams",
      "openrtc dist keeps the native incoming stream projection",
    );
  }
  assertIncludes(bundle, "onIncomingStream", "openrtc dist keeps incoming channel dispatch");
}

function assertOpenRtcTauriDist() {
  const file = join(openRtcTauriPackageRoot, "dist/runtime/ipc.js");
  const source = readFileSync(file, "utf8");
  assertIncludes(source, "plugin:openrtc-tauri-plugin|", "openrtc-tauri dist invokes the Tauri plugin namespace");
  assertNotIncludes(source, "plugin:openrtc|", "openrtc-tauri dist excludes the retired legacy plugin namespace");
  assertNotIncludes(source, "fallbackToBareCommands", "openrtc-tauri dist excludes bare-command IPC fallback");

  if (useWorkspaceOpenRtcContract) {
    const rustSource = readFileSync(join(openRtcRoot, "crates/openrtc-tauri-plugin/src/lib.rs"), "utf8");
    assertIncludes(rustSource, "OpenRtcTauriConfig", "openrtc-tauri Rust exposes its 2.0 public-key configuration");
    assertIncludes(rustSource, "NativeDeviceKeySigner", "openrtc-tauri Rust delegates device-key storage and signing to the host");
    assertIncludes(rustSource, "openrtc_set_identity_credential", "openrtc-tauri Rust accepts provider-neutral identity credentials");
    assertNotIncludes(rustSource, "VITE_OPENRTC_SPACE_KEY", "openrtc-tauri Rust must not recognize the retired shared space key");
  } else {
    const corePackage = JSON.parse(
      readFileSync(join(assistantRoot, "packages/core/package.json"), "utf8"),
    );
    for (const [packageName, packageRoot] of [
      ["openrtc", openRtcPackageRoot],
      ["openrtc-tauri", openRtcTauriPackageRoot],
    ]) {
      const installedPackage = JSON.parse(
        readFileSync(join(packageRoot, "package.json"), "utf8"),
      );
      const declaredRange = corePackage.dependencies?.[packageName];
      const allowedRanges = new Set([
        installedPackage.version,
        `^${installedPackage.version}`,
      ]);
      if (!allowedRanges.has(declaredRange)) {
        throw new Error(
          `[native-build-e2e] core ${packageName} declaration does not match the installed published package ${installedPackage.version}`,
        );
      }
    }
    for (const app of ["desktop", "mobile"]) {
      const cargo = readFileSync(
        join(assistantRoot, `apps/${app}/src-tauri/Cargo.toml`),
        "utf8",
      );
      const declaredVersion = cargo.match(
        /openrtc-tauri-plugin\s*=\s*\{\s*version\s*=\s*"([^"]+)"/,
      )?.[1];
      const cargoLock = readFileSync(
        join(assistantRoot, `apps/${app}/src-tauri/Cargo.lock`),
        "utf8",
      );
      const lockedVersion = cargoLock.match(
        /\[\[package\]\]\s*\nname = "openrtc-tauri-plugin"\s*\nversion = "([^"]+)"/,
      )?.[1];
      if (!declaredVersion || declaredVersion.replace(/^=/, "") !== lockedVersion) {
        throw new Error(
          `[native-build-e2e] ${app} openrtc-tauri-plugin manifest and published lock selection differ`,
        );
      }
    }
  }
}

function assertAppBuild(app) {
  const appRoot = join(assistantRoot, `apps/${app}`);
  const distRoot = join(appRoot, "dist");
  const indexHtml = readFileSync(join(distRoot, "index.html"), "utf8");
  const entryFiles = [...indexHtml.matchAll(/src="([^"]+index-[^"]+\.js)"/g)];
  if (entryFiles.length === 0) {
    throw new Error(`[native-build-e2e] ${app} build has no index entry chunk`);
  }
  const bundle = readFiles(join(distRoot, "assets"), ".js").map((file) => readFileSync(file, "utf8")).join("\n");
  assertIncludes(bundle, "startManagedSession", `${app} bundle starts native managed sessions`);
  assertIncludes(bundle, "incoming_projected_streams", `${app} bundle consumes projected native streams`);
  assertIncludes(bundle, "native-ipc", `${app} bundle recognizes native IPC runtime`);
  assertIncludes(bundle, "tauri-ipc", `${app} bundle recognizes Tauri IPC runtime`);
  assertNotIncludes(bundle, "fallbackToBareCommands", `${app} bundle excludes bare-command IPC fallback`);
  assertIncludes(bundle, "plugin:openrtc-tauri-plugin", `${app} bundle invokes the registered Tauri plugin namespace`);
  assertNotIncludes(bundle, "/assistant/pair", `${app} bundle excludes the retired QR handoff path`);
  assertNotIncludes(bundle, "pairing-link", `${app} bundle excludes the retired pairing-link protocol`);
  assertIncludes(bundle, "user-scoped", `${app} bundle uses owned-device discovery`);
  assertIncludes(bundle, "app-user-device", `${app} bundle uses owned-device managed sessions`);
  assertNotIncludes(bundle, "assistant-control-plane", `${app} bundle must not ship the retired shared space`);
  if (describeEnvSource("VITE_OPENRTC_API_KEY") !== "fallback") {
    assertNotIncludes(
      bundle,
      FALLBACK_OPENRTC_API_KEY,
      `${app} bundle must not mask assistant/.env VITE_OPENRTC_API_KEY with the harness fallback key`,
    );
  }
  const controlPlaneSource = readFileSync(
    join(assistantRoot, "packages/core/src/browser.ts"),
    "utf8",
  );
  assertIncludes(
    controlPlaneSource,
    "rootClient.devices.start({",
    `${app} activates one explicit authenticated devices capability`,
  );
  assertIncludes(
    controlPlaneSource,
    'autoConnect: "online"',
    `${app} only auto-connects currently online devices`,
  );
  assertIncludes(
    controlPlaneSource,
    "runtimeFromCapability(deviceHandle)",
    `${app} keeps low-level access behind the active capability handle`,
  );
  assertNotIncludes(controlPlaneSource, "setAuthContext", `${app} must not reopen sockets for token refresh`);
  assertNotIncludes(controlPlaneSource, "nativeTrustTokenProvider", `${app} must not continuously refresh App Check`);
  assertNotIncludes(
    controlPlaneSource,
    "VITE_OPENRTC_SPACE_KEY",
    `${app} control plane must not read the retired shared space key`,
  );

  const capability = JSON.parse(
    readFileSync(join(appRoot, `src-tauri/capabilities/${app}-main.json`), "utf8"),
  );
  if (!capability.permissions?.includes("openrtc-tauri-plugin:default")) {
    throw new Error(`[native-build-e2e] ${app} capability is missing openrtc-tauri-plugin:default`);
  }

  const schemaPath = join(appRoot, "src-tauri/gen/schemas/acl-manifests.json");
  if (existsSync(schemaPath)) {
    const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
    const plugin = schema["openrtc-tauri-plugin"];
    const grantedPermissions = new Set(plugin?.default_permission?.permissions ?? []);
    for (const group of plugin?.default_permission?.permissions ?? []) {
      for (const permission of plugin?.permission_sets?.[group]?.permissions ?? []) {
        grantedPermissions.add(permission);
      }
    }
    if (!grantedPermissions.has("allow-start-rtc-managed-session")) {
      throw new Error(`[native-build-e2e] ${app} generated ACL schema does not expose start_rtc_managed_session`);
    }
    if (!grantedPermissions.has("allow-list-rtc-connection-states")) {
      throw new Error(`[native-build-e2e] ${app} generated ACL schema does not expose list_rtc_connection_states`);
    }
  }

  if (app === "mobile") {
    const tauriConfig = JSON.parse(readFileSync(join(appRoot, "src-tauri/tauri.conf.json"), "utf8"));
    if (!tauriConfig.bundle?.iOS?.frameworks?.includes("SystemConfiguration.framework")) {
      throw new Error("[native-build-e2e] mobile Tauri config is missing SystemConfiguration.framework");
    }
    const project = readFileSync(join(appRoot, "src-tauri/gen/apple/project.yml"), "utf8");
    assertIncludes(project, "SystemConfiguration.framework", "mobile generated Xcode project links SystemConfiguration");
  }

  if (app === "desktop") {
    const tauriConfig = JSON.parse(readFileSync(join(appRoot, "src-tauri/tauri.conf.json"), "utf8"));
    if (!tauriConfig.bundle?.externalBin?.includes("binaries/uv")) {
      throw new Error("[native-build-e2e] desktop Tauri config is missing the Hermes uv sidecar");
    }
    const hermesBackend = readFileSync(join(appRoot, "src-tauri/src/hermes_backend.rs"), "utf8");
    assertIncludes(hermesBackend, "BaseDirectory::Resource", "desktop Hermes backend resolves packaged uv resources");
    assertIncludes(hermesBackend, "choose_uv_path", "desktop Hermes backend keeps uv resolution order explicit");
  }
}

function readFiles(root, extension) {
  const files = [];
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      files.push(...readFiles(path, extension));
    } else if (path.endsWith(extension)) {
      files.push(path);
    }
  }
  return files;
}

function assertIncludes(source, needle, label) {
  if (!source.includes(needle)) {
    throw new Error(`[native-build-e2e] missing ${label}: ${needle}`);
  }
}

function assertNotIncludes(source, needle, label) {
  if (source.includes(needle)) {
    throw new Error(`[native-build-e2e] forbidden ${label}: ${needle}`);
  }
}

function assertNotMatches(source, pattern, label) {
  if (pattern.test(source)) {
    throw new Error(`[native-build-e2e] forbidden ${label}: ${pattern}`);
  }
}

function assertMatches(source, pattern, label) {
  if (!pattern.test(source)) {
    throw new Error(`[native-build-e2e] missing ${label}: ${pattern}`);
  }
}

function loadViteEnvFiles(mode) {
  const filenames = [".env", ".env.local", `.env.${mode}`, `.env.${mode}.local`];
  const values = {};
  const sources = new Map();

  for (const filename of filenames) {
    const path = join(assistantRoot, filename);
    if (!existsSync(path)) {
      continue;
    }
    const parsed = parseDotenv(readFileSync(path, "utf8"));
    for (const [key, value] of Object.entries(parsed)) {
      values[key] = value;
      sources.set(key, filename);
    }
  }

  return { values, sources };
}

function parseDotenv(source) {
  const values = {};
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) {
      continue;
    }
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      const commentIndex = value.search(/\s#/);
      if (commentIndex >= 0) {
        value = value.slice(0, commentIndex).trim();
      }
    }
    values[match[1]] = value.replace(/\\n/g, "\n");
  }
  return values;
}

function describeEnvSource(key) {
  if (process.env[key]) {
    return "process";
  }
  if (viteEnv.sources.has(key)) {
    return viteEnv.sources.get(key);
  }
  return "fallback";
}

function run(command, commandArgs, options) {
  console.log(`[native-build-e2e] ${command} ${commandArgs.join(" ")}`);
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, commandArgs, {
      cwd: options.cwd,
      env: options.env,
      stdio: "inherit",
    });
    child.on("error", rejectPromise);
    child.on("exit", (code, signal) => {
      if (code === 0) {
        resolvePromise();
        return;
      }
      rejectPromise(new Error(`${command} ${commandArgs.join(" ")} failed with ${signal ?? code}`));
    });
  });
}
