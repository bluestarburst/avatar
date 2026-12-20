import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

/** Hermes 1.0.0, the release profile operations require, as installed by the desktop app on this machine. */
const RELEASES = join(process.env.APPDATA ?? "", "app.openrtc.avatar.desktop", "hermes", "releases");
const HERMES_RELEASE = process.env.ASSISTANT_HERMES_RELEASE
  ?? (existsSync(RELEASES) ? readdirSync(RELEASES).map(id => join(RELEASES, id, "hermes-agent-1.0.0")).find(release => existsSync(release)) : undefined)
  ?? join(RELEASES, "hermes-agent-1.0.0");
const HERMES_PYTHON = process.env.ASSISTANT_HERMES_PYTHON
  ?? join(HERMES_RELEASE, "venv", "Scripts", "python.exe");
// Resolved from a string: a DOM test environment replaces the global URL.
const SUPPORT = dirname(fileURLToPath(import.meta.url));
const SRC_TAURI = join(SUPPORT, "..", "..", "src-tauri", "src");
const BRIDGE = join(SUPPORT, "hermes_profile_bridge.py");

/** True when the Hermes runtime this test drives is installed. */
export const hermesProfileRuntimeAvailable = existsSync(HERMES_PYTHON) && existsSync(join(HERMES_RELEASE, "hermes_cli"));

/**
 * One desktop's own Hermes home, driven through the desktop's `manage_profiles`.
 * Every call returns Hermes' result object (`status: "ok" | "busy" | ...`).
 */
export class HermesProfileBridge {
  readonly home: string;
  private child!: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  private next = 0;
  private ready!: Promise<void>;

  private constructor(home: string) {
    this.home = home;
    this.launch();
  }

  private launch(): void {
    this.child = spawn(HERMES_PYTHON, ["-I", "-B", BRIDGE, SRC_TAURI, HERMES_RELEASE], {
      env: { ...process.env, HERMES_HOME: this.home, ASSISTANT_HERMES_ROOT: this.home, PYTHONIOENCODING: "utf-8" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let markReady!: () => void;
    let failReady!: (error: Error) => void;
    this.ready = new Promise<void>((done, fail) => { markReady = done; failReady = fail; });
    createInterface({ input: this.child.stdout }).on("line", line => {
      const message = JSON.parse(line) as { ready?: boolean; id?: number; result?: unknown; error?: string };
      if (message.ready) return markReady();
      const waiter = this.pending.get(message.id!);
      this.pending.delete(message.id!);
      if (message.error !== undefined) waiter?.reject(new Error(message.error));
      else waiter?.resolve(message.result);
    });
    this.child.once("exit", code => failReady(new Error(`Hermes bridge exited with ${code}`)));
  }

  private async stop(): Promise<void> {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      const exited = new Promise<void>(done => this.child.once("exit", () => done()));
      this.child.stdin.end();
      this.child.kill();
      await exited;
    }
  }

  /** A new Hermes process over the same home, as after the app restarts. */
  async restart(): Promise<void> {
    await this.stop();
    this.launch();
    await this.ready;
  }

  static async start(): Promise<HermesProfileBridge> {
    const home = mkdtempSync(join(tmpdir(), "assistant-hermes-home-"));
    const bridge = new HermesProfileBridge(home);
    await bridge.ready;
    bridge.directories.push(home);
    return bridge;
  }

  private readonly directories: string[] = [];

  /** Runs one `manage_profiles` request and resolves with Hermes' result. */
  call(params: Record<string, unknown>): Promise<any> {
    const id = ++this.next;
    return new Promise((resolvePromise, reject) => {
      this.pending.set(id, { resolve: resolvePromise, reject });
      this.child.stdin.write(JSON.stringify({ id, params }) + "\n");
    });
  }

  /** The desktop's `ProfileOps.manageModels`: the same command the Tauri owner runs. */
  manageModels(command: Record<string, unknown>): Promise<any> {
    return this.call(command);
  }

  async profileIds(): Promise<string[]> {
    const result = await this.call({ operation: "profiles_list" });
    if (result.status !== "ok") throw new Error(result.reason ?? "profiles_list failed");
    return result.profiles.map((profile: { profileId: string }) => profile.profileId);
  }

  async close(): Promise<void> {
    await this.stop();
    for (const directory of this.directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  }
}
