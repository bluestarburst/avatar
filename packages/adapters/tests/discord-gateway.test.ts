import { afterEach, expect, it, vi } from "vitest";
import { HermesDashboardManagementAdapter } from "../src/hermes/dashboardManagement.js";

const channel = (enabled = false, tokenSet = false, users = "") => ({ platforms: [{
  id: "discord", enabled, configured: tokenSet, gateway_running: true, state: enabled ? "pending_restart" : "disabled",
  env_vars: [{ key: "DISCORD_BOT_TOKEN", is_set: tokenSet, value: null, redacted_value: "should-not-reach-the-UI" },
    { key: "DISCORD_ALLOWED_USERS", is_set: Boolean(users), value: users }],
}] });

afterEach(() => vi.useRealTimers());

it.each(["connected", "foreground", "startup_failed", "timeout", "restart_failed"])("observes the acknowledged restart through %s without replaying side effects", async outcome => {
  vi.useFakeTimers();
  let restarting = false;
  let generation = 1;
  let actionRunning = true;
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (init?.method === "PUT") return Response.json({ ok: true, hot_served: false });
    if (path === "/api/gateway/restart") { restarting = true; return Response.json({ ok: true, pid: 99 }); }
    if (path === "/api/actions/gateway-restart/status") return Response.json({ pid: 99, running: actionRunning, exit_code: actionRunning ? null : outcome === "restart_failed" ? 1 : 0 });
    if (path === "/api/status") return Response.json({ gateway_pid: generation, gateway_updated_at: String(generation) + (restarting ? "-heartbeat" : "") });
    const value = channel(true, true, "123456789012345678");
    if (["connected", "foreground"].includes(outcome)) value.platforms[0].state = "connected";
    if (restarting && generation === 2 && outcome === "startup_failed") Object.assign(value.platforms[0], {
      gateway_running: false, state: "startup_failed", error_message: "Message Content Intent is disabled in the Developer Portal.",
    });
    return Response.json(value);
  });
  const adapter = new HermesDashboardManagementAdapter({ baseUrl: "http://127.0.0.1:1234", token: "owner-only", version: "0.21.6", hostDeviceId: "host", fetch });
  let done = false;
  const operation = adapter.discord.configure({ enabled: true }).then(value => { done = true; return value; });
  await vi.advanceTimersByTimeAsync(0);
  expect(restarting).toBe(true);
  expect(done).toBe(false);
  actionRunning = outcome === "foreground";
  await vi.advanceTimersByTimeAsync(1500);
  if (outcome !== "restart_failed") expect(done).toBe(false); // Old connected/failure state cannot certify a new restart.
  if (outcome !== "timeout") generation = outcome === "foreground" ? 99 : 2;
  await vi.advanceTimersByTimeAsync(50000);
  const result = await operation;
  expect(result).toMatchObject({ outcome: ["connected", "foreground"].includes(outcome) ? "connected" : outcome === "timeout" ? "pending" : "failed" });
  if (outcome === "startup_failed") expect(result.message).toContain("Message Content Intent");
  expect(fetch.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
  expect(fetch.mock.calls.filter(([url]) => new URL(String(url)).pathname === "/api/gateway/restart")).toHaveLength(1);
});

it("uses native Discord APIs on the default host profile, preserving a saved credential across disable/enable", async () => {
  let saved = channel();
  let generation = 1;
  const requests: { path: string; method: string; profile: string | null; body?: any }[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ path: url.pathname, method: init?.method ?? "GET", profile: url.searchParams.get("profile"), body });
    if (init?.method === "PUT") {
      saved = channel(body.enabled, Boolean(body.env.DISCORD_BOT_TOKEN) || saved.platforms[0].configured,
        body.env.DISCORD_ALLOWED_USERS ?? saved.platforms[0].env_vars[1].value ?? "");
      return Response.json({ ok: true, hot_served: false });
    }
    if (url.pathname.endsWith("/restart")) { generation++; saved.platforms[0].state = saved.platforms[0].enabled ? "connected" : "disabled"; return Response.json({ ok: true, pid: 321 }); }
    if (url.pathname === "/api/status") return Response.json({ gateway_pid: generation });
    if (url.pathname === "/api/actions/gateway-restart/status") return Response.json({ pid: 321, running: false, exit_code: 0 });
    return Response.json(saved);
  });
  const adapter = new HermesDashboardManagementAdapter({ baseUrl: "http://127.0.0.1:1234", token: "owner-only", version: "0.21.6", hostDeviceId: "host", fetch });
  expect(await adapter.discord.status()).toMatchObject({ enabled: false, botTokenSet: false });
  expect(requests).toHaveLength(1); // Reading settings must never start a gateway.
  await expect(adapter.discord.configure({ enabled: true })).rejects.toThrow("token");
  expect(requests.every(request => request.method === "GET")).toBe(true);
  const result = await adapter.discord.configure({ enabled: true, botToken: "test.discord.token", allowedUserIds: ["123456789012345678"] });
  expect(result).toMatchObject({ restarting: true, outcome: "connected", status: { enabled: true, connected: true, botTokenSet: true } });
  expect(JSON.stringify(result)).not.toContain("test.discord.token");
  expect(JSON.stringify(result)).not.toContain("should-not-reach-the-UI");
  await adapter.discord.configure({ enabled: false });
  await adapter.discord.configure({ enabled: true });
  await adapter.discord.restart();
  const writes = requests.filter(request => request.method === "PUT");
  expect(writes.map(request => request.body)).toEqual([
    { enabled: true, env: { DISCORD_BOT_TOKEN: "test.discord.token", DISCORD_ALLOWED_USERS: "123456789012345678" } },
    { enabled: false, env: {} }, { enabled: true, env: {} },
  ]);
  expect(requests.filter(request => request.path === "/api/gateway/restart")).toHaveLength(4);
  expect(requests.every(request => request.profile === "default")).toBe(true);
});

it("does not replay an ambiguous configuration or expose a token echoed by a failed native write", async () => {
  let mutations = 0;
  const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PUT") { mutations++; throw new Error("Sensitive rejected token: test.discord.token"); }
    return Response.json(channel());
  });
  const adapter = new HermesDashboardManagementAdapter({ baseUrl: "http://127.0.0.1:1234", token: "owner-only", version: "0.21.6", hostDeviceId: "host", fetch });
  await expect(adapter.discord.configure({ enabled: true, botToken: "test.discord.token", allowedUserIds: ["123456789012345678"] }))
    .rejects.toThrow("could not be fully confirmed");
  expect(mutations).toBe(1);
  expect(await adapter.discord.status()).toMatchObject({ enabled: false });
  expect(mutations).toBe(1);
  await expect(adapter.discord.configure({ enabled: true, botToken: "test.discord.token", allowedUserIds: ["*"] })).rejects.toThrow("numeric");
  expect(mutations).toBe(1);
});

it('prepares local Discord speech before one native restart and serializes it with text configuration', async () => {
  let release!: () => void;
  const calls: string[] = []; let generation = 1;
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input)); const path = url.pathname; calls.push(path);
    if (path.endsWith('/discord-voice')) {
      expect(url.searchParams.has('profile')).toBe(false);
      const body = JSON.parse(String(init?.body)); expect(body).toEqual({ action:'prepare' });
      await new Promise<void>(resolve => { release = resolve; });
      return Response.json({prepared:true,provider:'pocket',stt:'Local Whisper',issues:[]});
    }
    if (path === '/api/gateway/restart') { generation++; return Response.json({ok:true,pid:123}); }
    if (path === '/api/actions/gateway-restart/status') return Response.json({pid:123,running:false,exit_code:0});
    if (path === '/api/status') return Response.json({gateway_pid:generation});
    const value=channel(true,true,'244909005909000192'); value.platforms[0].state='connected'; return Response.json(value);
  });
  const adapter=new HermesDashboardManagementAdapter({baseUrl:'http://127.0.0.1:1234',token:'test-only',version:'0.21.6',hostDeviceId:'host',fetch});
  const pending=adapter.discord.voice!.prepare();
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  await expect(adapter.discord.configure({enabled:false})).rejects.toThrow('already in progress');
  expect(calls).not.toContain('/api/gateway/restart');
  release();
  await expect(pending).resolves.toMatchObject({voice:{prepared:true},gateway:{outcome:'connected'}});
  expect(calls.filter(path => path === '/api/gateway/restart')).toHaveLength(1);
});
