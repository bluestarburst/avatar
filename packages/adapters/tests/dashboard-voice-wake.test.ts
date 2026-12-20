import { describe, expect, it, vi } from "vitest";
import { HermesDashboardManagementAdapter } from "../src/hermes/dashboardManagement.js";

describe("Hermes Gateway voice and wake status", () => {
  it("advertises probed voice and wake capabilities to clients for each profile", async () => {
    const management = new HermesDashboardManagementAdapter({
      baseUrl: "http://127.0.0.1:34567",
      token: "local-test-token",
      version: "0.21.5",
      hostDeviceId: "desktop-1",
      gatewayControl: async () => ({}),
      gatewayProbe: async (method, params) => {
        if (method === "voice.toggle") return { available: params.profile === "default" };
        return { available: params.profile === "default", capture: "local", local_input_available: true };
      },
      fetch: (async (input: RequestInfo | URL) => {
        const path = new URL(String(input)).pathname;
        if (path === "/api/profiles") return Response.json({ profiles: [{ name: "default" }, { name: "other" }] });
        if (path === "/api/config") return Response.json({});
        if (path === "/api/tools/computer-use/status") return Response.json({ installed: true, ready: true });
        throw new Error(`Unexpected Hermes request: ${path}`);
      }) as typeof globalThis.fetch,
    });

    const harnesses = await management.harnesses("desktop-1", "authority-1");
    expect(harnesses.find((harness) => harness.profileId === "default")?.features)
      .toEqual(expect.arrayContaining(["voice_mode", "wake_word", "computer_use"]));
    expect(harnesses.find((harness) => harness.profileId === "other")?.features)
      .not.toContain("voice_mode");
    expect(harnesses.find((harness) => harness.profileId === "other")?.features)
      .not.toContain("wake_word");
  });

  it("reports the gateway's actual state without claiming Assistant owns its microphone", async () => {
    const gatewayProbe = vi.fn(async (method: string, params: Record<string, unknown>) => {
      expect(params.profile).toBe("default");
      if (method === "voice.toggle") return { enabled: true, available: true, tts: true, record_key: "ctrl+b" };
      return { enabled: true, available: true, owner_surface: "tui", listening: false, phrase: "hey hermes" };
    });
    const management = new HermesDashboardManagementAdapter({
      baseUrl: "http://127.0.0.1:34567",
      token: "local-test-token",
      version: "0.21.5",
      hostDeviceId: "desktop-1",
      gatewayProbe,
      fetch: (async (input: RequestInfo | URL) => {
        const path = new URL(String(input)).pathname;
        if (path === "/api/config") return Response.json({});
        if (path === "/api/tools/computer-use/status") return Response.json({ installed: true, ready: true });
        throw new Error(`Unexpected Hermes request: ${path}`);
      }) as typeof globalThis.fetch,
    });

    const statuses = await management.featureStatus("default");
    expect(statuses.find((item) => item.feature === "voice_mode")).toMatchObject({
      supported: false, configured: true, running: false,
      configuration: { enabled: true, available: true },
    });
    expect(statuses.find((item) => item.feature === "wake_word")).toMatchObject({
      supported: false, configured: true, running: false,
      configuration: { owner_surface: "tui", listening: false },
    });
    expect(gatewayProbe).toHaveBeenCalledWith("voice.toggle", { action: "status", profile: "default" });
    expect(gatewayProbe).toHaveBeenCalledWith("wake.status", { surface: "gui", profile: "default" });
  });

  it("surfaces the native profile-scope refusal instead of advertising another profile's microphone", async () => {
    const reason = "Hermes voice and wake on this host require the default profile; named profiles need a separate profile-bound runtime.";
    const management = new HermesDashboardManagementAdapter({
      baseUrl: "http://127.0.0.1:34567", token: "local-test-token", version: "0.21.5", hostDeviceId: "desktop-1",
      gatewayProbe: async () => { throw new Error(reason); },
      gatewayControl: async () => { throw new Error(reason); },
      fetch: (async (input: RequestInfo | URL) => {
        const path = new URL(String(input)).pathname;
        if (path === "/api/profiles") return Response.json({ profiles: [{ name: "coder" }] });
        if (path === "/api/config") return Response.json({});
        if (path === "/api/tools/computer-use/status") return Response.json({ ready: true });
        throw new Error(`Unexpected Hermes request: ${path}`);
      }) as typeof globalThis.fetch,
    });
    const statuses = await management.featureStatus("coder");
    for (const feature of ["wake_word", "voice_mode"]) {
      expect(statuses.find((status) => status.feature === feature)).toMatchObject({ supported: false, reason });
    }
    const [harness] = await management.harnesses("desktop-1", "epoch");
    expect(harness.features).not.toContain("voice_mode");
    expect(harness.features).not.toContain("wake_word");
    await expect(management.configureFeature("coder", "voice_mode", { enabled: true })).rejects.toThrow(reason);
  });

  it("uses Hermes Gateway for explicit local voice and wake controls", async () => {
    let voiceEnabled = false;
    let wakeEnabled = false;
    let wakeListening = false;
    const gatewayControl = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "voice.toggle") voiceEnabled = params.action === "on";
      if (method === "wake.start") { wakeEnabled = true; wakeListening = true; }
      if (method === "wake.stop") { wakeEnabled = false; wakeListening = false; }
      return {};
    });
    const management = new HermesDashboardManagementAdapter({
      baseUrl: "http://127.0.0.1:34567",
      token: "local-test-token",
      version: "0.21.5",
      hostDeviceId: "desktop-1",
      gatewayControl,
      gatewayProbe: async (method) => method === "voice.toggle"
        ? { enabled: voiceEnabled, available: true, details: "" }
        : { enabled: wakeEnabled, available: true, listening: wakeListening,
          owned_by_caller: wakeListening, owner_surface: wakeListening ? "gui" : null,
          capture: "local", local_input_available: true, hint: "" },
      fetch: (async (input: RequestInfo | URL) => {
        const path = new URL(String(input)).pathname;
        if (path === "/api/config") return Response.json({});
        if (path === "/api/tools/computer-use/status") return Response.json({ installed: true, ready: true });
        throw new Error(`Unexpected Hermes request: ${path}`);
      }) as typeof globalThis.fetch,
    });
    expect(await management.configureFeature("default", "wake_word", { enabled: true }))
      .toMatchObject({ supported: true, configured: true, running: true });
    expect(gatewayControl).toHaveBeenCalledWith("voice.toggle", { action: "on", profile: "default" });
    expect(gatewayControl).toHaveBeenCalledWith("wake.start", {
      surface: "gui", persist: true, client_capture: false, profile: "default",
    });
    expect(await management.configureFeature("default", "voice_mode", { enabled: false }))
      .toMatchObject({ supported: true, configured: false });
    expect(gatewayControl).toHaveBeenCalledWith("wake.stop", { persist: true, profile: "default" });
    expect(gatewayControl).toHaveBeenCalledWith("voice.toggle", { action: "off", profile: "default" });
  });

  it("keeps the remaining feature status available when gateway probes fail", async () => {
    const management = new HermesDashboardManagementAdapter({
      baseUrl: "http://127.0.0.1:34567",
      token: "local-test-token",
      version: "0.21.5",
      hostDeviceId: "desktop-1",
      gatewayProbe: async () => { throw new Error("Gateway unavailable"); },
      fetch: (async (input: RequestInfo | URL) => {
        const path = new URL(String(input)).pathname;
        if (path === "/api/config") return Response.json({});
        if (path === "/api/tools/computer-use/status") return Response.json({ installed: true, ready: true });
        throw new Error(`Unexpected Hermes request: ${path}`);
      }) as typeof globalThis.fetch,
    });
    expect((await management.featureStatus("default")).find((item) => item.feature === "computer_use"))
      .toMatchObject({ supported: true, running: false });
  });
});
