import { describe, expect, it, vi } from "vitest";
import {
  HermesHarnessCommandExecutor,
  HermesJobsApiAdapter,
  HermesRevisionConflictError,
  harnessHostUnavailableOutcome,
  hermesCapabilitiesForVersion,
  type HermesManagementAdapter,
} from "../src/index.js";
import { HarnessRpcClient, InMemoryHarnessDeliveryRepository, createHarnessId, deviceRuntimeSnapshotSchema, harnessCommandEnvelopeSchema, type HarnessWireMessage } from "@assistant/core/harness-fleet";
import runtimeSnapshot from "../../core/tests/fixtures/device-runtime-snapshot.json";

const job = {
  id: "job-1",
  name: "Morning briefing",
  prompt: "Summarize today's work",
  schedule: "0 8 * * *",
  enabled: true,
  created_at: "2026-08-09T12:00:00Z",
  updated_at: "2026-08-09T12:00:00Z",
};

function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

describe("Hermes management adapters", () => {
  it("reports only version/platform-backed management features", () => {
    expect(hermesCapabilitiesForVersion("0.19.0", "darwin")).toMatchObject({
      acp: true, profiles: true, jobsApi: true, jobsSurface: "api-server", wakeWord: false, voiceMode: false, computerUse: true,
    });
    expect(hermesCapabilitiesForVersion("0.18.0", "darwin")).toMatchObject({ acp: false, jobsApi: false });
    expect(hermesCapabilitiesForVersion("0.19.0", "ios")).toMatchObject({ computerUse: false, localModels: false });
  });

  it("keeps capability detection browser-safe when Node globals are absent", () => {
    const nodeProcess = globalThis.process;
    const nodeNavigator = globalThis.navigator;
    vi.stubGlobal("process", undefined);
    vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "Assistant WebView" });
    try {
      expect(hermesCapabilitiesForVersion("0.19.0")).toMatchObject({ computerUse: true, localModels: true });
    } finally {
      vi.stubGlobal("process", nodeProcess);
      vi.stubGlobal("navigator", nodeNavigator);
    }
  });

  it("requires an authenticated loopback Jobs API", () => {
    expect(() => new HermesJobsApiAdapter({
      baseUrl: "https://example.com",
      token: "secret",
      harnessIdForProfile: (profile) => `hermes:desktop-1:${profile}`,
    })).toThrow("loopback");
    expect(() => new HermesJobsApiAdapter({
      baseUrl: "http://127.0.0.1:9119",
      token: "",
      harnessIdForProfile: (profile) => `hermes:desktop-1:${profile}`,
    })).toThrow("token");
  });

  it("forwards the optional idempotency header without assuming backend deduplication", async () => {
    const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST") {
        expect(new Headers(init.headers).get("idempotency-key")).toBe("job-migration:migration-1");
      }
      return response(job);
    });
    const adapter = new HermesJobsApiAdapter({
      baseUrl: "http://127.0.0.1:9119",
      token: "jobs-token",
      harnessIdForProfile: (profile) => `hermes:desktop-1:${profile}`,
      fetch: fetch as typeof globalThis.fetch,
    });
    await adapter.create("personal", {
      name: "Morning briefing",
      prompt: "Summarize today's work",
      schedule: "0 8 * * *",
      idempotencyKey: "job-migration:migration-1",
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("uses the Hermes API, reads canonical state after mutation, and never exposes the token in the URL", async () => {
    let current = { ...job };
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      expect(url.searchParams.get("profile")).toBe("personal");
      expect(url.href).not.toContain("jobs-token");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer jobs-token");
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as { updates: Record<string, unknown> };
        current = { ...current, ...body.updates, updated_at: "2026-08-09T12:01:00Z" };
        return response(current);
      }
      return response(current);
    });
    const adapter = new HermesJobsApiAdapter({
      baseUrl: "http://127.0.0.1:9119",
      token: "jobs-token",
      harnessIdForProfile: (profile) => `hermes:desktop-1:${profile}`,
      fetch: fetch as typeof globalThis.fetch,
    });
    const initial = await adapter.get("personal", "job-1");
    expect(initial).toMatchObject({ name: "Morning briefing" });
    expect(initial.revision).toBeGreaterThan(0);
    const updated = await adapter.update("personal", "job-1", initial.revision, { name: "Daily briefing" });
    expect(updated.name).toBe("Daily briefing");
    expect(updated.revision).not.toBe(initial.revision);
    expect(fetch.mock.calls.map((call) => call[1]?.method)).toEqual(["GET", "GET", "PUT", "GET"]);
  });

  it("supports Hermes' documented API-server Jobs surface without profile query leakage", async () => {
    let current = { ...job };
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      expect(url.searchParams.has("profile")).toBe(false);
      if (url.pathname === "/api/jobs" && (init?.method ?? "GET") === "GET") {
        return response({ jobs: [current] });
      }
      if (url.pathname === "/api/jobs/job-1" && init?.method === "PATCH") {
        current = { ...current, ...JSON.parse(String(init.body)), updated_at: "2026-08-09T12:01:00Z" };
        return response({ job: current });
      }
      if (url.pathname === "/api/jobs/job-1") return response({ job: current });
      throw new Error(`unexpected request ${init?.method ?? "GET"} ${url.pathname}`);
    });
    const adapter = new HermesJobsApiAdapter({
      baseUrl: "http://127.0.0.1:8642",
      token: "jobs-token",
      surface: "api-server",
      harnessIdForProfile: (profile) => `hermes:desktop-1:${profile}`,
      fetch: fetch as typeof globalThis.fetch,
    });
    expect(await adapter.list("personal")).toHaveLength(1);
    const initial = await adapter.get("personal", "job-1");
    expect((await adapter.update("personal", "job-1", initial.revision, { name: "Stable API" })).name).toBe("Stable API");
    expect(fetch.mock.calls.map((call) => call[1]?.method ?? "GET")).toEqual(["GET", "GET", "GET", "PATCH", "GET"]);
  });

  it("rejects stale edits before invoking the Hermes mutation", async () => {
    const fetch = vi.fn(async () => response(job));
    const adapter = new HermesJobsApiAdapter({
      baseUrl: "http://localhost:9119",
      token: "jobs-token",
      harnessIdForProfile: (profile) => `hermes:desktop-1:${profile}`,
      fetch: fetch as typeof globalThis.fetch,
    });
    await adapter.get("personal", "job-1");
    await expect(adapter.update("personal", "job-1", 9, { name: "Stale" })).rejects.toBeInstanceOf(HermesRevisionConflictError);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("derives the same canonical revision after adapter restart", async () => {
    const fetch = vi.fn(async () => response(job));
    const options = {
      baseUrl: "http://localhost:9119",
      token: "jobs-token",
      harnessIdForProfile: (profile: string) => `hermes:desktop-1:${profile}`,
      fetch: fetch as typeof globalThis.fetch,
    };
    const before = await new HermesJobsApiAdapter(options).get("personal", "job-1");
    const after = await new HermesJobsApiAdapter(options).get("personal", "job-1");
    expect(after.revision).toBe(before.revision);
  });

  it.each(["jobs.create", "jobs.run"] as const)("does not repeat %s after an external success loses its durable result", async (action) => {
    const receipts = new InMemoryHarnessDeliveryRepository();
    const createJob = vi.fn(async () => job);
    const makeExecutor = () => new HermesHarnessCommandExecutor({
      management: { createJob, runJob: createJob } as unknown as HermesManagementAdapter,
      hostDeviceId: "desktop-1", harnessId: createHarnessId("desktop-1", "personal"),
      profileId: "personal", authorityEpoch: "authority-1", receipts,
      now: () => new Date("2026-08-09T12:01:00.000Z"),
    });
    const command = harnessCommandEnvelopeSchema.parse({
      protocolVersion: 1, type: "command", messageId: "create-message", senderDeviceId: "phone-1",
      targetDeviceId: "desktop-1", harnessId: createHarnessId("desktop-1", "personal"),
      authorityEpoch: "authority-1", issuedAt: "2026-08-09T12:00:00.000Z",
      expiresAt: "2026-08-09T12:05:00.000Z",
      command: action === "jobs.run"
        ? { commandId: "run-command", action, jobId: "job-1", expectedRevision: 1, expectedAuthorityEpoch: "authority-1" }
        : { commandId: "create-command", action, draftId: "draft-1",
        expectedAuthorityEpoch: "authority-1", name: "Job", prompt: "Work",
        schedule: { kind: "cron", expression: "0 8 * * *" }, enabled: false },
    });
    vi.spyOn(receipts, "recordResult").mockRejectedValueOnce(new Error("disk unavailable"));
    await expect(makeExecutor().execute(command)).rejects.toThrow("disk unavailable");
    const recovered = await makeExecutor().execute(command);
    expect(recovered.result).toMatchObject({ status: "error", error: { code: "hermes_execution_uncertain" } });
    expect(createJob).toHaveBeenCalledTimes(1);
    if (action === "jobs.run") return;
    // A new transport command must not recreate the same product draft either.
    const retry = structuredClone(command);
    retry.command.commandId = "new-command";
    expect((await makeExecutor().execute(retry)).result.status).toBe("error");
    expect(createJob).toHaveBeenCalledTimes(1);
  });

  it("serializes and deduplicates remote management commands with action-bound ACKs", async () => {
    const updateJob = vi.fn(async () => ({
      jobId: "job-1",
      harnessId: createHarnessId("desktop-1", "personal"),
      name: "Canonical",
      prompt: "Do the work",
      schedule: { kind: "cron" as const, expression: "0 8 * * *" },
      enabled: true,
      revision: 5,
      createdAt: "2026-08-09T12:00:00.000Z",
      updatedAt: "2026-08-09T12:01:00.000Z",
    }));
    const management = { updateJob } as unknown as HermesManagementAdapter;
    let id = 0;
    const executor = new HermesHarnessCommandExecutor({
      management,
      hostDeviceId: "desktop-1",
      harnessId: createHarnessId("desktop-1", "personal"),
      profileId: "personal",
      authorityEpoch: "authority-1",
      now: () => new Date("2026-08-09T12:01:00.000Z"),
      id: () => `generated-${++id}`,
    });
    const command = harnessCommandEnvelopeSchema.parse({
      protocolVersion: 1,
      type: "command",
      messageId: "message-1",
      senderDeviceId: "phone-1",
      targetDeviceId: "desktop-1",
      harnessId: createHarnessId("desktop-1", "personal"),
      authorityEpoch: "authority-1",
      issuedAt: "2026-08-09T12:00:00.000Z",
      expiresAt: "2026-08-09T12:05:00.000Z",
      command: {
        commandId: "command-1",
        action: "jobs.update",
        jobId: "job-1",
        expectedAuthorityEpoch: "authority-1",
        expectedRevision: 4,
        patch: { name: "Canonical" },
      },
    });
    const [first, duplicate] = await Promise.all([executor.execute(command), executor.execute(command)]);
    expect(updateJob).toHaveBeenCalledTimes(1);
    expect(first.result).toMatchObject({ status: "completed", canonicalRevision: 5 });
    expect(duplicate).toMatchObject({ duplicate: true, ack: { outcome: "duplicate", action: "jobs.update" } });
  });

  it("serializes two-controller edits so exactly one stale-head race succeeds", async () => {
    let revision = 10;
    const updateJob = vi.fn(async (_profileId: string, _jobId: string, expectedRevision: number, patch: { name?: string }) => {
      if (expectedRevision !== revision) throw new HermesRevisionConflictError(expectedRevision, revision);
      revision += 1;
      return {
        jobId: "job-1", harnessId: createHarnessId("desktop-1", "personal"), name: patch.name ?? "Job",
        prompt: "Do the work", schedule: { kind: "cron" as const, expression: "0 8 * * *" }, enabled: true,
        revision, createdAt: "2026-08-09T12:00:00.000Z", updatedAt: "2026-08-09T12:01:00.000Z",
      };
    });
    const executor = new HermesHarnessCommandExecutor({
      management: { updateJob } as unknown as HermesManagementAdapter,
      hostDeviceId: "desktop-1", harnessId: createHarnessId("desktop-1", "personal"), profileId: "personal",
      authorityEpoch: "authority-1", now: () => new Date("2026-08-09T12:01:00.000Z"), id: () => crypto.randomUUID(),
    });
    const edit = (senderDeviceId: string, name: string) => harnessCommandEnvelopeSchema.parse({
      protocolVersion: 1, type: "command", messageId: `message-${senderDeviceId}`, senderDeviceId,
      targetDeviceId: "desktop-1", harnessId: createHarnessId("desktop-1", "personal"), authorityEpoch: "authority-1",
      issuedAt: "2026-08-09T12:00:00.000Z", expiresAt: "2026-08-09T12:05:00.000Z",
      command: { commandId: `command-${senderDeviceId}`, action: "jobs.update", jobId: "job-1",
        expectedAuthorityEpoch: "authority-1", expectedRevision: 10, patch: { name } },
    });
    const outcomes = await Promise.all([edit("phone-a", "A"), edit("phone-b", "B")].map((command) => executor.execute(command)));
    expect(outcomes.map((outcome) => outcome.result.status).sort()).toEqual(["completed", "conflict"]);
    expect(updateJob).toHaveBeenCalledTimes(2);
    expect(revision).toBe(11);
  });

  it("answers a stale authority epoch so the controller adopts the host's epoch and resends once", async () => {
    const harnessId = createHarnessId("desktop-1", "personal");
    const listHarnesses = vi.fn(async () => []);
    const executor = new HermesHarnessCommandExecutor({
      management: {} as unknown as HermesManagementAdapter,
      hostDeviceId: "desktop-1", harnessId, profileId: "personal", authorityEpoch: "authority-current",
      authorizeSender: async (sender) => sender === "phone-1", listHarnesses,
    });
    const sent: string[] = [];
    let client!: HarnessRpcClient;
    client = new HarnessRpcClient({
      timeoutMs: 5_000,
      send: async (command) => {
        sent.push(command.authorityEpoch);
        const outcome = await executor.execute(command);
        queueMicrotask(() => client.receive(outcome.result as HarnessWireMessage));
      },
    });
    const route = { localDeviceId: "phone-1", targetDeviceId: "desktop-1", harnessId, authorityEpoch: "authority-stale" };

    await expect(client.request(route, { action: "fleet.list" })).resolves.toMatchObject({ status: "completed", authorityEpoch: "authority-current" });
    expect(sent).toEqual(["authority-stale", "authority-current"]);
    expect(listHarnesses).toHaveBeenCalledTimes(1);

    await client.request(route, { action: "fleet.list" });
    expect(sent.slice(2)).toEqual(["authority-current"]);
  });

  it("answers a command the host cannot run yet so the controller fails fast instead of timing out", async () => {
    const harnessId = createHarnessId("desktop-1", "personal");
    let client!: HarnessRpcClient;
    client = new HarnessRpcClient({
      timeoutMs: 5_000,
      send: async (command) => {
        const outcome = harnessHostUnavailableOutcome(command, { hostDeviceId: "desktop-1", authorityEpoch: command.authorityEpoch });
        queueMicrotask(() => client.receive(outcome.result as HarnessWireMessage));
      },
    });
    const route = { localDeviceId: "phone-1", targetDeviceId: "desktop-1", harnessId, authorityEpoch: "authority-1" };

    await expect(client.request(route, { action: "model.status" })).rejects.toThrow("Hermes on this host is not ready yet.");
  });

  it("rejects unenrolled controllers and reuses a durable result after host restart", async () => {
    const listJobs = vi.fn(async () => []);
    const management = { listJobs } as unknown as HermesManagementAdapter;
    const results = new Map<string, any>();
    const receipts = {
      result: async (commandId: string) => results.get(commandId),
      recordResult: async (result: any) => {
        if (results.has(result.commandId)) return "duplicate" as const;
        results.set(result.commandId, result);
        return "stored" as const;
      },
    };
    const makeExecutor = (authorized: boolean) => new HermesHarnessCommandExecutor({
      management,
      hostDeviceId: "desktop-1",
      harnessId: createHarnessId("desktop-1", "personal"),
      profileId: "personal",
      authorityEpoch: "authority-1",
      authorizeSender: async () => authorized,
      receipts,
      now: () => new Date("2026-08-09T12:01:00.000Z"),
      id: () => crypto.randomUUID(),
    });
    const list = harnessCommandEnvelopeSchema.parse({
      protocolVersion: 1, type: "command", messageId: "message-list", senderDeviceId: "phone-1",
      targetDeviceId: "desktop-1", harnessId: createHarnessId("desktop-1", "personal"), authorityEpoch: "authority-1",
      issuedAt: "2026-08-09T12:00:00.000Z", expiresAt: "2026-08-09T12:05:00.000Z",
      command: { commandId: "command-list", action: "jobs.list", expectedAuthorityEpoch: "authority-1" },
    });
    await expect(makeExecutor(false).execute(list)).rejects.toThrow("not an authorized controller");
    expect(listJobs).not.toHaveBeenCalled();
    await makeExecutor(true).execute(list);
    const afterRestart = await makeExecutor(true).execute({ ...list, messageId: "message-list-retry" });
    expect(listJobs).toHaveBeenCalledTimes(1);
    expect(afterRestart).toMatchObject({ duplicate: true, ack: { outcome: "duplicate", ackedMessageId: "message-list-retry" } });
  });

  it("routes provider catalogs and revisioned assignments through the Hermes management adapter", async () => {
    const modelStatus = vi.fn(async () => ({
      supported: true,
      provider: "ollama",
      selectedModel: "qwen3.5:2b",
      recommendedModel: "qwen3.5:2b",
      availableModels: ["qwen3.5:2b"],
      systemMemoryGb: 16,
    }));
    const configureModel = vi.fn(async (_profileId: string, provider: string, model: string) => ({
      supported: true,
      provider,
      selectedModel: model,
      availableModels: [model],
    }));
    const profileRevision = `sha256:${"a".repeat(64)}`;
    const executor = new HermesHarnessCommandExecutor({
      profileControl: async () => ({ status: "ok", profile: { profileId: "personal", displayName: "Personal", description: "", instructions: "", revision: profileRevision, protected: false, gatewayRunning: false } }),
      management: { modelStatus, configureModel } as unknown as HermesManagementAdapter,
      hostDeviceId: "desktop-1",
      harnessId: createHarnessId("desktop-1", "personal"),
      profileId: "personal",
      authorityEpoch: "authority-1",
      now: () => new Date("2026-08-09T12:01:00.000Z"),
      id: () => crypto.randomUUID(),
    });
    const envelope = (command: Record<string, unknown>) => harnessCommandEnvelopeSchema.parse({
      protocolVersion: 1,
      type: "command",
      messageId: `message-${crypto.randomUUID()}`,
      senderDeviceId: "phone-1",
      targetDeviceId: "desktop-1",
      harnessId: createHarnessId("desktop-1", "personal"),
      authorityEpoch: "authority-1",
      issuedAt: "2026-08-09T12:00:00.000Z",
      expiresAt: "2026-08-09T12:05:00.000Z",
      command: { ...command, commandId: `command-${crypto.randomUUID()}`, expectedAuthorityEpoch: "authority-1" },
    });
    const status = await executor.execute(envelope({ action: "model.status" }));
    expect(status.result.payload).toMatchObject({ selectedModel: "qwen3.5:2b", systemMemoryGb: 16 });
    const configured = await executor.execute(envelope({ action: "model.configure", connectionId: "ollama", model: "qwen3.5:2b", expectedProfileRevision: profileRevision }));
    expect(configured.result.payload).toMatchObject({ selectedModel: "qwen3.5:2b" });
    expect(modelStatus).toHaveBeenCalledWith("personal");
    expect(configureModel).toHaveBeenCalledWith("personal", "ollama", "qwen3.5:2b", profileRevision);
  });
});

describe("remote profile management", () => {
  const initialRevision = `sha256:${"a".repeat(64)}`;
  const nextRevision = `sha256:${"b".repeat(64)}`;
  const profile = {
    profileId: "personal", displayName: "Research", description: "Find references",
    instructions: "Check the source before making claims.", revision: initialRevision,
    protected: false, gatewayRunning: false,
  };

  function fixture(profileId = "personal") {
    let current = { ...profile, profileId };
    const profileControl = vi.fn(async (input: import("../src/hermes/managementAdapter.js").HermesModelsCommand) => {
      if (input.operation === "profile_read") return { status: "ok" as const, profile: current };
      if (input.operation === "profile_create" && input.profileId !== current.profileId) {
        current = { ...current, profileId: input.profileId };
        return { status: "ok" as const, profile: current };
      }
      if (input.operation === "profile_save" && input.expectedRevision === current.revision) {
        current = { ...current, displayName: input.displayName, description: input.description,
          instructions: input.instructions, revision: nextRevision };
        return { status: "ok" as const, profile: current };
      }
      if (input.operation === "profile_delete" && input.expectedRevision === current.revision) {
        return { status: "ok" as const, profiles: [] };
      }
      return { status: "unavailable" as const, reason: "Profile already exists or revision changed." };
    });
    const configureModel = vi.fn(async (_profileId: string, provider: string, model: string) => ({
      supported: true, provider, selectedModel: model, availableModels: [model],
    }));
    const harnessId = createHarnessId("desktop-1", profileId);
    const executor = new HermesHarnessCommandExecutor({
      profileControl, management: { configureModel } as unknown as HermesManagementAdapter,
      hostDeviceId: "desktop-1", harnessId, profileId, authorityEpoch: "authority-1",
      authorizeSender: async (sender) => sender === "paired-phone",
      now: () => new Date("2026-08-09T12:01:00.000Z"),
    });
    return {
      profileControl, configureModel,
      request: (command: Record<string, unknown>, senderDeviceId = "paired-phone") => executor.execute(
        harnessCommandEnvelopeSchema.parse({
          protocolVersion: 1, type: "command", messageId: crypto.randomUUID(),
          senderDeviceId, targetDeviceId: "desktop-1", harnessId, authorityEpoch: "authority-1",
          issuedAt: "2026-08-09T12:00:00.000Z", expiresAt: "2026-08-09T12:05:00.000Z",
          command: { commandId: crypto.randomUUID(), expectedAuthorityEpoch: "authority-1", ...command },
        })),
    };
  }

  it.each([
    { action: "profile.read", profileId: "personal" },
    { action: "profile.create", profileId: "new", displayName: "New" },
    { action: "profile.update", profileId: "personal", expectedProfileRevision: initialRevision, patch: { description: "New" } },
    { action: "profile.delete", profileId: "personal", expectedProfileRevision: initialRevision, confirmation: "personal" },
    { action: "model.configure", connectionId: "ollama", model: "qwen3.5:4b", expectedProfileRevision: initialRevision },
  ])("checks pairing before executing $action", async (command) => {
    const { request, profileControl, configureModel } = fixture();
    await expect(request(command, "revoked-phone")).rejects.toThrow("not an authorized controller");
    expect(profileControl).not.toHaveBeenCalled();
    expect(configureModel).not.toHaveBeenCalled();
  });

  it("creates on the addressed host and leaves an existing ID untouched", async () => {
    const { request } = fixture("default");
    const command = { action: "profile.create", profileId: "new", displayName: "New profile" };
    expect((await request(command)).result).toMatchObject({
      status: "completed", payload: { profileId: "new", displayName: "New profile" },
    });
    expect((await request(command)).result.status).toBe("error");
  });

  it("rejects stale edits, deletes and model assignments after a native profile change", async () => {
    const { request, profileControl, configureModel } = fixture();
    const update = { action: "profile.update", profileId: "personal", expectedProfileRevision: initialRevision,
      patch: { displayName: "New name" } };
    expect((await request(update)).result).toMatchObject({
      status: "completed", payload: { ...profile, displayName: "New name", revision: nextRevision },
    });
    for (const command of [
      update,
      { action: "profile.delete", profileId: "personal", confirmation: "personal", expectedProfileRevision: initialRevision },
      { action: "model.configure", connectionId: "ollama", model: "qwen3.5:4b", expectedProfileRevision: initialRevision },
    ]) {
      expect((await request(command)).result).toMatchObject({ status: "conflict", error: { code: "stale_revision" } });
    }
    expect(profileControl.mock.calls.filter(([input]) => input.operation === "profile_save")).toHaveLength(1);
    expect(configureModel).not.toHaveBeenCalled();
    expect((await request({ action: "profile.delete", profileId: "personal", confirmation: "personal",
      expectedProfileRevision: nextRevision })).result).toMatchObject({ status: "completed", payload: { deleted: true } });
  });

  it("answers device.settings with the probed picture and applies a voice change", async () => {
    const deviceSettings = vi.fn(async (voiceModel?: "pocket" | "omnivoice") => ({
      engines: [{ kind: "ollama", name: "Ollama", endpoint: "http://127.0.0.1:11434", models: ["qwen"] }],
      installedModels: ["qwen"],
      hardware: { ramBytes: 1024, vramBytes: null, gpu: null },
      voiceModel: voiceModel ?? "omnivoice",
    }));
    const harnessId = createHarnessId("desktop-1", "default");
    const executor = new HermesHarnessCommandExecutor({
      management: {} as HermesManagementAdapter,
      hostDeviceId: "desktop-1", harnessId, profileId: "default", authorityEpoch: "authority-1",
      authorizeSender: async () => true, deviceSettings,
      now: () => new Date("2026-08-09T12:01:00.000Z"),
    });
    const envelope = (commandId: string, voiceModel?: "pocket" | "omnivoice") => harnessCommandEnvelopeSchema.parse({
      protocolVersion: 1, type: "command", messageId: `message-${commandId}`, senderDeviceId: "phone-1",
      targetDeviceId: "desktop-1", harnessId, authorityEpoch: "authority-1",
      issuedAt: "2026-08-09T12:00:00.000Z", expiresAt: "2026-08-09T12:05:00.000Z",
      command: {
        commandId, action: "device.settings", expectedAuthorityEpoch: "authority-1",
        ...(voiceModel ? { voiceModel } : {}),
      },
    });
    const read = await executor.execute(envelope("command-read"));
    expect(read.result.status).toBe("completed");
    expect(read.result.payload).toMatchObject({ voiceModel: "omnivoice", engines: [{ name: "Ollama" }] });
    expect(JSON.stringify(read.result.payload)).not.toContain("sk-");
    const write = await executor.execute(envelope("command-voice", "pocket"));
    expect(deviceSettings).toHaveBeenLastCalledWith("pocket");
    expect(write.result.payload).toMatchObject({ voiceModel: "pocket" });
  });

  it("dispatches runtime RPCs to the host operations and returns their results", async () => {
    const snapshot = deviceRuntimeSnapshotSchema.parse(runtimeSnapshot);
    const mutate = vi.fn(async () => ({ ...snapshot, keepModelReady: true }));
    const setupModel = vi.fn(async () => ({ started: true, model: "qwen" }));
    const removeModel = vi.fn(async () => ({ removed: ["avatar-qwen4-35b-a3b:0123456789ab-64k", "qwen4:35b-a3b"], snapshot }));
    const manageModels = vi.fn(async () => ({ status: "ok" as const, changed: true }));
    const harnessId = createHarnessId(snapshot.deviceId, "default");
    const executor = new HermesHarnessCommandExecutor({
      management: {} as HermesManagementAdapter,
      hostDeviceId: snapshot.deviceId, harnessId, profileId: "default", authorityEpoch: "authority-1",
      authorizeSender: async () => true,
      now: () => new Date("2026-08-09T12:01:00.000Z"),
      deviceRuntimes: {
        read: async () => snapshot,
        mutate,
        setupModel,
        removeModel,
        retrySetup: async () => ({ started: false }),
        updateManaged: async () => ({ message: "Updated", snapshot }),
        manageModels,
      },
    });
    let sequence = 0;
    async function request(command: Record<string, unknown>) {
      const id = ++sequence;
      const { result } = await executor.execute(harnessCommandEnvelopeSchema.parse({
        protocolVersion: 1, type: "command", messageId: `message-${id}`, senderDeviceId: "phone-1",
        targetDeviceId: snapshot.deviceId, harnessId, authorityEpoch: "authority-1",
        issuedAt: "2026-08-09T12:00:00.000Z", expiresAt: "2026-08-09T12:05:00.000Z",
        command: { ...command, commandId: `runtime-${id}`, expectedAuthorityEpoch: "authority-1" },
      }));
      expect(result.status).toBe("completed");
      return result.payload;
    }
    expect(await request({ action: "device.runtimes.read" })).toEqual(snapshot);
    expect(await request({ action: "device.runtimes.mutate", keepModelReady: true })).toMatchObject({ keepModelReady: true });
    expect(mutate).toHaveBeenCalledWith(expect.objectContaining({ keepModelReady: true }));
    expect(await request({ action: "device.runtimes.setupModel", model: "qwen" })).toEqual({ started: true, model: "qwen" });
    expect(setupModel).toHaveBeenCalledWith("qwen");
    expect(await request({ action: "device.runtimes.removeModel", model: "qwen4:35b-a3b" })).toEqual({
      removed: ["avatar-qwen4-35b-a3b:0123456789ab-64k", "qwen4:35b-a3b"],
      snapshot,
    });
    expect(removeModel).toHaveBeenCalledWith("qwen4:35b-a3b");
    expect(await request({ action: "device.runtimes.retrySetup" })).toEqual({ started: false });
    expect(await request({ action: "device.runtimes.updateManaged" })).toEqual({ message: "Updated", snapshot });
    expect(await request({ action: "device.runtimes.manageModels", command: { operation: "refresh" } })).toEqual({ status: "ok", changed: true });
    expect(manageModels).toHaveBeenCalledWith({ operation: "refresh" });
  });

  it("rejects deletion of an enrolled host's built-in profile before calling Hermes", async () => {
    const { request, profileControl } = fixture("assistant-companion");
    const result = await request({ action: "profile.delete", profileId: "assistant-companion",
      expectedProfileRevision: initialRevision, confirmation: "assistant-companion" });
    expect(result.result).toMatchObject({ status: "error", error: { message: expect.stringContaining("protected") } });
    expect(profileControl).not.toHaveBeenCalled();
  });
});
