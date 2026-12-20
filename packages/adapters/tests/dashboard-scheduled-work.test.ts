import { describe, expect, it } from "vitest";
import { HermesDashboardManagementAdapter } from "../src/hermes/dashboardManagement.js";

const job = {
  id: "job-1",
  name: "Morning plan",
  prompt: "Plan my day",
  schedule: { kind: "cron", expr: "0 9 * * *", display: "0 9 * * *" },
  schedule_display: "0 9 * * *",
  enabled: true,
};

function adapter(fetch: typeof globalThis.fetch): HermesDashboardManagementAdapter {
  return new HermesDashboardManagementAdapter({
    baseUrl: "http://127.0.0.1:34567",
    token: "local-test-token",
    version: "0.21.5",
    hostDeviceId: "desktop-1",
    fetch,
  });
}

describe("Hermes scheduled work", () => {
  it("starts the one host gateway before creating an active job", async () => {
    let running = false;
    const requests: string[] = [];
    const management = adapter((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      requests.push(`${init?.method} ${url.pathname}?${url.searchParams}`);
      if (url.pathname === "/api/profiles") {
        return Response.json({ profiles: [{ name: "default", is_default: true, gateway_running: running }] });
      }
      if (url.pathname === "/api/gateway/start") {
        expect(url.searchParams.get("profile")).toBe("default");
        running = true;
        return Response.json({ ok: true });
      }
      if (url.pathname === "/api/cron/jobs" || url.pathname === "/api/cron/jobs/job-1") {
        expect(running).toBe(true);
        return Response.json(job);
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as typeof globalThis.fetch);

    expect(await management.createJob("default", {
      name: "Morning plan", prompt: "Plan my day", schedule: "0 9 * * *", enabled: true,
    })).toMatchObject({ jobId: "job-1", enabled: true, schedule: { kind: "cron", expression: "0 9 * * *" } });
    expect(requests).toEqual([
      "GET /api/profiles?", "POST /api/gateway/start?profile=default", "GET /api/profiles?",
      "POST /api/cron/jobs?profile=default", "GET /api/cron/jobs/job-1?profile=default",
    ]);
  });

  it("does not create an active job if Hermes cannot start its scheduler", async () => {
    const requests: string[] = [];
    const management = adapter((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      requests.push(url.pathname);
      if (url.pathname === "/api/profiles") {
        return Response.json({ profiles: [{ name: "default", gateway_running: false }] });
      }
      if (url.pathname === "/api/gateway/start") return Response.json({ error: "launchd failed" }, { status: 500 });
      throw new Error(`Unexpected request: ${init?.method} ${url.pathname}`);
    }) as typeof globalThis.fetch);

    await expect(management.createJob("default", {
      name: "Morning plan", prompt: "Plan my day", schedule: "0 9 * * *", enabled: true,
    })).rejects.toThrow("Hermes management POST /api/gateway/start failed (500)");
    expect(requests).toEqual(["/api/profiles", "/api/gateway/start"]);
  });

  it("creates a disabled job atomically paused without starting a gateway", async () => {
    const requests: string[] = [];
    const management = adapter((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      requests.push(url.pathname);
      if (url.pathname === "/api/cron/jobs" && init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toMatchObject({ paused: true, deliver: "bot-chat:assistant-companion" });
        return Response.json({ ...job, enabled: false });
      }
      if (url.pathname === "/api/cron/jobs/job-1" && init?.method === "GET") {
        return Response.json({ ...job, enabled: false });
      }
      throw new Error(`Unexpected request: ${init?.method} ${url.pathname}`);
    }) as typeof globalThis.fetch);

    expect(await management.createJob("default", {
      name: "Morning plan", prompt: "Plan my day", schedule: "0 9 * * *", enabled: false,
    })).toMatchObject({ jobId: "job-1", enabled: false });
    expect(requests).toEqual(["/api/cron/jobs", "/api/cron/jobs/job-1"]);
  });

  it("reads Hermes' stored cron, interval, and once schedule objects", async () => {
    const management = adapter((async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/api/cron/jobs");
      return Response.json([
        job,
        { ...job, id: "job-2", schedule: { kind: "interval", minutes: 60, display: "every 60m" }, schedule_display: "every 60m" },
        { ...job, id: "job-3", schedule: { kind: "once", run_at: "2026-10-01T09:00:00-05:00" }, schedule_display: "2026-10-01T09:00:00-05:00" },
      ]);
    }) as typeof globalThis.fetch);

    expect((await management.listJobs("default")).map((item) => item.schedule)).toEqual([
      { kind: "cron", expression: "0 9 * * *" },
      { kind: "interval", expression: "every 60m" },
      { kind: "once", expression: "2026-10-01T09:00:00-05:00" },
    ]);
  });

  it("keeps script-only and skill-only jobs in the task list", async () => {
    const management = adapter((async (input: RequestInfo | URL) => {
      expect(new URL(String(input)).pathname).toBe("/api/cron/jobs");
      return Response.json([
        { ...job, id: "script-job", prompt: "", script: "/home/hermes/scripts/cleanup.py", no_agent: true },
        { ...job, id: "skill-job", prompt: "", skills: ["daily-briefing"] },
      ]);
    }) as typeof globalThis.fetch);

    expect((await management.listJobs("default")).map(({ jobId, prompt, script, skills, noAgent }) => ({ jobId, prompt, script, skills, noAgent }))).toEqual([
      { jobId: "script-job", prompt: "", script: "/home/hermes/scripts/cleanup.py", skills: undefined, noAgent: true },
      { jobId: "skill-job", prompt: "", script: undefined, skills: ["daily-briefing"], noAgent: false },
    ]);
  });
});
