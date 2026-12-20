/**
 * Answers `avatar ui state | actions | call` for the open Avatar window.
 * Every action runs the window's own code — the handler a button calls, a
 * `tauriBridge` export, a replication store method, or a raw Tauri command — so
 * an agent can make any change the UI can without a second implementation.
 * Agent callers are held for the owner's approval in the desktop before the
 * request reaches this host.
 */

export interface CtlUiAction {
  /** One line for `avatar ui actions`. */
  describe: string;
  run(args: unknown): unknown;
}

export interface CtlUiHost {
  state(): unknown;
  /** Named actions the window offers, such as `prompt.send`. */
  actions(): Record<string, CtlUiAction>;
  /** Exported functions of `tauriBridge`, called as `bridge.<name>` with an argument array. */
  bridge?: Record<string, unknown>;
  /** The replication store, called as `replica.<method>` with an argument array. */
  replica?(): object | undefined;
  /** Raw Tauri commands, called as `invoke.<command>` with an argument object. */
  invoke?(command: string, args: Record<string, unknown>): Promise<unknown>;
  /** Tells the window's views that replicated settings changed. */
  replicaChanged?(): void;
}

export interface CtlUiRequest {
  id: string;
  kind: "state" | "actions" | "call";
  action?: string | null;
  args?: unknown;
}

function functionNames(target: object | undefined): string[] {
  if (!target) return [];
  const names = new Set<string>();
  for (let proto: object | null = target; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name !== "constructor" && typeof (target as Record<string, unknown>)[name] === "function") names.add(name);
    }
  }
  return [...names].sort();
}

function argumentList(args: unknown): unknown[] {
  if (args === undefined || args === null) return [];
  return Array.isArray(args) ? args : [args];
}

/** Results cross a JSON pipe; `undefined` becomes null and class instances become plain data. */
function plain(value: unknown): unknown {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value, (_key, item: unknown) => typeof item === "bigint" ? item.toString() : item) ?? "null");
}

export function listCtlUiActions(host: CtlUiHost): Record<string, string> {
  const listed: Record<string, string> = {};
  for (const [name, action] of Object.entries(host.actions())) listed[name] = action.describe;
  for (const name of Object.keys(host.bridge ?? {}).sort()) {
    if (typeof host.bridge![name] === "function") listed[`bridge.${name}`] = "tauriBridge export; args: JSON array of its parameters";
  }
  for (const name of functionNames(host.replica?.())) {
    listed[`replica.${name}`] = "replication store method; args: JSON array of its parameters";
  }
  if (host.invoke) listed["invoke.<command>"] = "any Tauri command this window may call; args: its argument object";
  return listed;
}

export async function runCtlUiRequest(host: CtlUiHost, request: CtlUiRequest): Promise<unknown> {
  if (request.kind === "state") return plain(await host.state());
  if (request.kind === "actions") return listCtlUiActions(host);
  const action = request.action ?? "";
  const named = host.actions()[action];
  if (named) return plain(await named.run(request.args ?? null));
  const dot = action.indexOf(".");
  const [scope, name] = dot > 0 ? [action.slice(0, dot), action.slice(dot + 1)] : ["", action];
  if (scope === "bridge" && host.bridge && typeof host.bridge[name] === "function") {
    return plain(await (host.bridge[name] as (...args: unknown[]) => unknown)(...argumentList(request.args)));
  }
  const replica = scope === "replica" ? host.replica?.() as Record<string, unknown> | undefined : undefined;
  if (replica && typeof replica[name] === "function") {
    const result = await (replica[name] as (...args: unknown[]) => unknown).apply(replica, argumentList(request.args));
    host.replicaChanged?.();
    return plain(result);
  }
  if (scope === "invoke" && name && host.invoke) {
    const args = request.args && typeof request.args === "object" && !Array.isArray(request.args) ? request.args as Record<string, unknown> : {};
    return plain(await host.invoke(name, args));
  }
  if (scope === "replica" && !replica) throw new Error("Replicated settings are not open yet in this window.");
  throw new Error(`Unknown Avatar action ${action || "(none)"}. Run \`avatar ui actions\` to list them.`);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === "string" ? error : JSON.stringify(error);
}

/** Answers each request with the host current at that moment. Returns a stop function. */
export function serveCtlUi(input: {
  host(): CtlUiHost | undefined;
  listen(handler: (request: CtlUiRequest) => void): Promise<() => void>;
  reply(id: string, result: unknown, error?: string): Promise<unknown>;
}): () => void {
  let stopped = false;
  let unlisten: (() => void) | undefined;
  void input.listen(request => {
    const host = input.host();
    const answer = host
      ? runCtlUiRequest(host, request).then(result => input.reply(request.id, result), error => input.reply(request.id, null, errorMessage(error)))
      : input.reply(request.id, null, "The Avatar window is still loading.");
    void answer.catch(() => undefined);
  }).then(stop => {
    if (stopped) stop(); else unlisten = stop;
  }).catch(() => undefined);
  return () => { stopped = true; unlisten?.(); };
}
