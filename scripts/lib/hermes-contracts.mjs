import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const SOURCE_VARIABLE = "ASSISTANT_TEST_HERMES_SOURCE";

function isDirectory(path) {
  return existsSync(path) && statSync(path).isDirectory();
}

/**
 * The interpreter Hermes itself runs on. An installed release keeps the packages it
 * added after setup, such as the voice ones, in an environment beside its home; the
 * `venv` in its source has none of them. Any other source runs on its own `venv`.
 */
export function findHermesPython(source) {
  const base = findVenvPython(source);
  const home = join(dirname(dirname(dirname(source))), "home");
  if (!base || !isDirectory(join(home, "installs"))) return base;
  const selected = spawnSync(base, ["-c",
    "import sys; from pathlib import Path; from pm.environments import project_python; print(project_python(Path(sys.argv[1])))",
    source], { cwd: source, encoding: "utf8", env: { ...process.env, HERMES_HOME: home, PYTHONDONTWRITEBYTECODE: "1" } });
  const python = selected.status === 0 ? selected.stdout.trim() : "";
  return existsSync(python) ? python : base;
}

function findVenvPython(source) {
  const executable = process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"];
  return ["venv", ".venv"]
    .map((venv) => join(source, venv, ...executable))
    .find((python) => existsSync(python));
}

function pinnedHermesVersion(assistantRoot) {
  const backend = readFileSync(join(assistantRoot, "apps/desktop/src-tauri/src/hermes_backend.rs"), "utf8");
  const version = /const HERMES_NATIVE_QUALIFIED_TAG: &str = "v([^"]+)";/u.exec(backend)?.[1];
  if (!version) throw new Error("HERMES_NATIVE_QUALIFIED_TAG was not found in hermes_backend.rs");
  return version;
}

function appDataRoot() {
  if (process.platform === "win32") return process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support");
  return process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");
}

/** The explicit source wins; otherwise the newest installed release of the pinned version. */
export function locateHermesSource(assistantRoot) {
  const explicit = process.env[SOURCE_VARIABLE];
  if (explicit) {
    const source = resolve(explicit);
    if (!isDirectory(source)) throw new Error(`${SOURCE_VARIABLE} is not a directory: ${source}`);
    return source;
  }
  const version = pinnedHermesVersion(assistantRoot);
  const candidates = ["app.openrtc.avatar.desktop", "app.openrtc.assistant.desktop"]
    .map((id) => join(appDataRoot(), id, "hermes", "releases"));
  const releases = candidates.find((dir) => isDirectory(dir)) ?? candidates[0];
  const installed = (isDirectory(releases) ? readdirSync(releases) : [])
    .map((install) => join(releases, install, `hermes-agent-${version}`))
    .filter((source) => isDirectory(source) && findVenvPython(source))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (!installed.length) {
    throw new Error(
      `No installed Hermes ${version} source with a venv under ${releases}. `
      + `Install the pinned release with the desktop app, or set ${SOURCE_VARIABLE}.`,
    );
  }
  return installed[0];
}

export function listHermesContracts(testsDirectory) {
  return readdirSync(testsDirectory)
    .filter((name) => /^hermes-.*\.test\.py$/u.test(name))
    .filter((name) => readFileSync(join(testsDirectory, name), "utf8").includes(SOURCE_VARIABLE))
    .sort();
}

/**
 * unittest exits 0 when tests are skipped, so the exit code alone cannot pass a
 * contract file. The final summary must also show tests ran and none skipped.
 */
export function unittestVerdict(exitCode, output) {
  const summary = [...output.matchAll(
    /^Ran (\d+) tests? in [\d.]+s\r?\n\r?\n(OK|FAILED|NO TESTS RAN)(?: \(([^)\r\n]*)\))?/gmu,
  )].at(-1);
  if (!summary) return { passed: false, detail: `no unittest summary (exit ${exitCode})` };
  const [, ran, outcome, counts] = summary;
  const detail = `ran ${ran}, ${outcome}${counts ? ` (${counts})` : ""}`;
  const passed = exitCode === 0 && outcome === "OK" && Number(ran) > 0
    && !/\bskipped=[1-9]/u.test(counts ?? "");
  return { passed, detail: exitCode === 0 ? detail : `${detail}, exit ${exitCode}` };
}
