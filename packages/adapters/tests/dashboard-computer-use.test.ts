import { describe, expect, it, vi } from "vitest";
import { HermesDashboardManagementAdapter } from "../src/hermes/dashboardManagement.js";

describe("Hermes ACP computer use management", () => {
  it("points to the permission action when macOS cannot verify either grant", async () => {
    const management = new HermesDashboardManagementAdapter({
      baseUrl: "http://127.0.0.1:34567",
      token: "local-test-token",
      version: "0.21.5",
      hostDeviceId: "desktop-1",
      fetch: (async (input: RequestInfo | URL) => {
        const path = new URL(String(input)).pathname;
        if (path === "/api/config") return Response.json({ platform_toolsets: { acp: ["hermes-acp", "computer_use"] } });
        if (path === "/api/tools/computer-use/status") return Response.json({
          installed: true, ready: false, can_grant: true, accessibility: null, screen_recording: null,
        });
        throw new Error(`Unexpected Hermes request: ${path}`);
      }) as typeof globalThis.fetch,
    });

    expect((await management.featureStatus("default")).find((item) => item.feature === "computer_use"))
      .toMatchObject({
        running: false,
        reason: "CuaDriver permissions have not been verified. Use Permissions to grant or check access.",
      });
  });

  it("shows the permission missing from Hermes' readiness payload", async () => {
    let screenRecording = false;
    const management = new HermesDashboardManagementAdapter({
      baseUrl: "http://127.0.0.1:34567",
      token: "local-test-token",
      version: "0.21.5",
      hostDeviceId: "desktop-1",
      fetch: (async (input: RequestInfo | URL) => {
        const path = new URL(String(input)).pathname;
        if (path === "/api/config") return Response.json({ platform_toolsets: { acp: ["hermes-acp", "computer_use"] } });
        if (path === "/api/tools/computer-use/status") return Response.json({
          installed: true,
          ready: screenRecording,
          can_grant: true,
          accessibility: true,
          screen_recording: screenRecording,
        });
        throw new Error(`Unexpected Hermes request: ${path}`);
      }) as typeof globalThis.fetch,
    });

    expect((await management.featureStatus("default")).find((item) => item.feature === "computer_use"))
      .toMatchObject({
        configured: true,
        running: false,
        reason: "CuaDriver needs Screen Recording permission.",
        configuration: { accessibility: true, screenRecording: false },
      });
    screenRecording = true;
    expect((await management.featureStatus("default")).find((item) => item.feature === "computer_use"))
      .toMatchObject({ configured: true, running: true, configuration: { screenRecording: true } });
  });

  it("reports an unavailable Hermes status endpoint without guessing permission state", async () => {
    const management = new HermesDashboardManagementAdapter({
      baseUrl: "http://127.0.0.1:34567",
      token: "local-test-token",
      version: "0.21.5",
      hostDeviceId: "desktop-1",
      fetch: (async (input: RequestInfo | URL) => {
        if (new URL(String(input)).pathname === "/api/config") {
          return Response.json({ platform_toolsets: { acp: ["hermes-acp", "computer_use"] } });
        }
        throw new Error("Hermes status endpoint unavailable");
      }) as typeof globalThis.fetch,
    });
    expect((await management.featureStatus("default")).find((item) => item.feature === "computer_use"))
      .toMatchObject({
        configured: true,
        running: false,
        reason: "Hermes could not read the Computer Use status. Recheck the host connection.",
        configuration: { accessibility: null, screenRecording: null },
      });
  });

  it("clears only the Computer Use global suppression from an older saved list", async () => {
    let config: Record<string, unknown> = {
      platform_toolsets: { acp: "['hermes-acp', 'computer_use']" },
      agent: { disabled_toolsets: "['computer_use', 'spotify']" },
    };
    const writes: Array<Record<string, unknown>> = [];
    const management = new HermesDashboardManagementAdapter({
      baseUrl: "http://127.0.0.1:34567",
      token: "local-test-token",
      version: "0.21.5",
      hostDeviceId: "desktop-1",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/config" && init?.method === "GET") return Response.json(config);
        if (url.pathname === "/api/config" && init?.method === "PUT") {
          const body = JSON.parse(String(init.body));
          writes.push(body);
          config = {
            platform_toolsets: body.config.platform_toolsets,
            agent: body.config.agent,
          };
          return Response.json({ ok: true });
        }
        if (url.pathname === "/api/tools/computer-use/status") {
          return Response.json({ installed: true, ready: true });
        }
        throw new Error(`Unexpected Hermes request: ${init?.method} ${url.pathname}`);
      }) as typeof globalThis.fetch,
    });

    expect((await management.featureStatus("default")).find((item) => item.feature === "computer_use"))
      .toMatchObject({ configured: false, running: false });
    expect(await management.configureFeature("default", "computer_use", { enabled: true }))
      .toMatchObject({ configured: true, running: true });
    expect(writes).toEqual([{ profile: "default", config: {
      platform_toolsets: { acp: ["hermes-acp", "computer_use"] },
      agent: { disabled_toolsets: ["spotify"] },
    } }]);
  });

  it("enables computer use for ACP while preserving other toolsets and config", async () => {
    let acp = ["hermes-acp", "skills", "mcp-local"];
    const writes: unknown[] = [];
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(url.searchParams.get("profile")).toBe("default");
      if (url.pathname === "/api/config" && init?.method === "GET") {
        return Response.json({ platform_toolsets: { acp }, provider_secret: "leave-on-host" });
      }
      if (url.pathname === "/api/config" && init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        writes.push(body);
        acp = body.config.platform_toolsets.acp;
        return Response.json({ ok: true });
      }
      if (url.pathname === "/api/tools/computer-use/status") {
        return Response.json({ installed: true, ready: true, can_grant: true });
      }
      throw new Error(`Unexpected Hermes request: ${init?.method} ${url.pathname}`);
    });
    const management = new HermesDashboardManagementAdapter({
      baseUrl: "http://127.0.0.1:34567",
      token: "local-test-token",
      version: "0.21.5",
      hostDeviceId: "desktop-1",
      fetch: fetch as typeof globalThis.fetch,
    });

    expect((await management.featureStatus("default")).find((item) => item.feature === "computer_use"))
      .toMatchObject({ supported: true, configured: false, running: false });
    expect(await management.configureFeature("default", "computer_use", { enabled: true }))
      .toMatchObject({ configured: true, running: true });
    expect(writes).toEqual([{ profile: "default", config: {
      platform_toolsets: { acp: ["hermes-acp", "skills", "mcp-local", "computer_use"] },
    } }]);
    expect(JSON.stringify(writes)).not.toContain("leave-on-host");

    expect(await management.configureFeature("default", "computer_use", { enabled: false }))
      .toMatchObject({ configured: false, running: false });
    expect(acp).toEqual(["hermes-acp", "skills", "mcp-local"]);
  });

  it("asks Hermes to install its own driver when enabling on a fresh host", async () => {
    let acp = ["hermes-acp"];
    const postSetup: unknown[] = [];
    const management = new HermesDashboardManagementAdapter({
      baseUrl: "http://127.0.0.1:34567",
      token: "local-test-token",
      version: "0.21.5",
      hostDeviceId: "desktop-1",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/config" && init?.method === "GET") {
          return Response.json({ platform_toolsets: { acp } });
        }
        if (url.pathname === "/api/config" && init?.method === "PUT") {
          acp = JSON.parse(String(init.body)).config.platform_toolsets.acp;
          return Response.json({ ok: true });
        }
        if (url.pathname === "/api/tools/computer-use/status") {
          return Response.json({ installed: false, ready: false });
        }
        if (url.pathname === "/api/tools/toolsets/computer_use/post-setup" && init?.method === "POST") {
          postSetup.push(JSON.parse(String(init.body)));
          return Response.json({ ok: true, action: "tools-post-setup" });
        }
        throw new Error(`Unexpected Hermes request: ${init?.method} ${url.pathname}`);
      }) as typeof globalThis.fetch,
    });

    expect(await management.configureFeature("default", "computer_use", { enabled: true }))
      .toMatchObject({ configured: true, running: false });
    expect(postSetup).toEqual([{ profile: "default", key: "cua_driver" }]);
  });
});
