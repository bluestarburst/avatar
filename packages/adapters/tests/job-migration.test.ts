import { describe, expect, it, vi } from "vitest";
import {
  InMemoryJobMigrationRepository,
  createHarnessId,
  type HermesJob,
} from "@assistant/core/harness-fleet";
import {
  HermesJobMigrationCoordinator,
  type HermesJobDraft,
  type HermesManagementAdapter,
} from "../src/index.js";

class FakeJobs {
  readonly jobs = new Map<string, HermesJob>();
  nextId = 1;
  failAfterPause = false;
  failAfterCreate = false;
  failAfterResume = false;

  constructor(readonly harnessId: string, readonly profileId: string) {}

  seed(job: HermesJob): void { this.jobs.set(job.jobId, structuredClone(job)); }
  async getJob(_profileId: string, jobId: string): Promise<HermesJob> {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error("Job was not found.");
    return structuredClone(job);
  }
  async listJobs(): Promise<HermesJob[]> { return [...this.jobs.values()].map((job) => structuredClone(job)); }
  async createJob(_profileId: string, draft: HermesJobDraft): Promise<HermesJob> {
    const job = makeJob(this.harnessId, `target-${this.nextId++}`, draft.enabled !== false, 1, {
      name: draft.name,
      prompt: draft.prompt,
      expression: draft.schedule,
      timezone: draft.timezone,
    });
    this.jobs.set(job.jobId, job);
    if (this.failAfterCreate) {
      this.failAfterCreate = false;
      throw new Error("simulated response loss after target creation");
    }
    return structuredClone(job);
  }
  async pauseJob(_profileId: string, jobId: string, expectedRevision: number): Promise<HermesJob> {
    const job = await this.getJob(this.profileId, jobId);
    if (job.revision !== expectedRevision) throw new Error("stale revision");
    const paused = { ...job, enabled: false, revision: job.revision + 1, updatedAt: later(job.updatedAt) };
    this.jobs.set(jobId, paused);
    if (this.failAfterPause) {
      this.failAfterPause = false;
      throw new Error("simulated response loss after source pause");
    }
    return structuredClone(paused);
  }
  async updateJob(
    _profileId: string,
    jobId: string,
    expectedRevision: number,
    patch: Partial<HermesJobDraft>,
  ): Promise<HermesJob> {
    const job = await this.getJob(this.profileId, jobId);
    if (job.revision !== expectedRevision) throw new Error("stale revision");
    const updated = {
      ...job,
      name: patch.name ?? job.name,
      prompt: patch.prompt ?? job.prompt,
      enabled: patch.enabled ?? job.enabled,
      revision: job.revision + 1,
      updatedAt: later(job.updatedAt),
    };
    this.jobs.set(jobId, updated);
    return structuredClone(updated);
  }
  async resumeJob(_profileId: string, jobId: string, expectedRevision: number): Promise<HermesJob> {
    const job = await this.getJob(this.profileId, jobId);
    if (job.revision !== expectedRevision) throw new Error("stale revision");
    const resumed = { ...job, enabled: true, revision: job.revision + 1, updatedAt: later(job.updatedAt) };
    this.jobs.set(jobId, resumed);
    if (this.failAfterResume) {
      this.failAfterResume = false;
      throw new Error("simulated response loss after target activation");
    }
    return structuredClone(resumed);
  }
  async deleteJob(_profileId: string, jobId: string, expectedRevision: number): Promise<void> {
    const job = await this.getJob(this.profileId, jobId);
    if (job.revision !== expectedRevision) throw new Error("stale revision");
    this.jobs.delete(jobId);
  }
}

function makeJob(
  harnessId: string,
  jobId: string,
  enabled: boolean,
  revision: number,
  values: { name?: string; prompt?: string; expression?: string; timezone?: string } = {},
): HermesJob {
  return {
    jobId,
    harnessId,
    name: values.name ?? "Morning briefing",
    prompt: values.prompt ?? "Summarize today's work",
    schedule: { kind: "cron", expression: values.expression ?? "0 8 * * *", timezone: values.timezone },
    enabled,
    revision,
    createdAt: "2026-08-09T12:00:00.000Z",
    updatedAt: "2026-08-09T12:00:00.000Z",
  };
}

function later(value: string): string {
  return new Date(Date.parse(value) + 1_000).toISOString();
}

function fixture() {
  const sourceHarnessId = createHarnessId("desktop-a", "default");
  const targetHarnessId = createHarnessId("desktop-b", "default");
  const source = new FakeJobs(sourceHarnessId, "default");
  const target = new FakeJobs(targetHarnessId, "default");
  source.seed(makeJob(sourceHarnessId, "job-1", true, 1));
  const repository = new InMemoryJobMigrationRepository();
  let tick = 0;
  const coordinator = new HermesJobMigrationCoordinator({
    source: source as unknown as HermesManagementAdapter,
    repository,
    resolveTarget: async () => ({
      hostDeviceId: "desktop-b",
      harnessId: targetHarnessId,
      profileId: "default",
      authorityEpoch: "authority-b",
      management: target as unknown as HermesManagementAdapter,
    }),
    now: () => new Date(Date.parse("2026-08-09T12:00:00.000Z") + tick++ * 1_000),
  });
  const input = {
    migrationId: "migration-1",
    sourceHarnessId,
    sourceProfileId: "default",
    sourceJobId: "job-1",
    expectedSourceRevision: 1,
    targetHostDeviceId: "desktop-b",
    targetHarnessId,
    targetProfileId: "default",
    targetAuthorityEpoch: "authority-b",
  };
  return { source, target, repository, coordinator, input };
}

describe("Hermes job migration", () => {
  it("keeps a script-only task on its source host instead of dropping its script", async () => {
    const { source, target, repository, coordinator, input } = fixture();
    source.seed({ ...await source.getJob("default", "job-1"), prompt: "", script: "/home/hermes/scripts/cleanup.py", noAgent: true });
    await expect(coordinator.migrate(input)).rejects.toThrow("cannot be moved");
    expect((await source.getJob("default", "job-1")).enabled).toBe(true);
    expect(await target.listJobs()).toEqual([]);
    expect(await repository.recoverableMigrations()).toEqual([]);
  });

  it("pauses the source, prepares the target paused, then commits exactly one scheduler", async () => {
    const { source, target, coordinator, input } = fixture();
    const migration = await coordinator.migrate(input);
    expect(migration).toMatchObject({ state: "committed", targetJobId: "target-1" });
    expect((await source.getJob("default", "job-1")).enabled).toBe(false);
    expect((await target.getJob("default", "target-1")).enabled).toBe(true);
    expect((await coordinator.migrate(input)).revision).toBe(migration.revision);
  });

  it.each(["source-pause", "target-create", "target-resume"] as const)(
    "recovers a crash window after %s without duplicating or enabling both jobs",
    async (failure) => {
      const { source, target, repository, coordinator, input } = fixture();
      if (failure === "source-pause") source.failAfterPause = true;
      if (failure === "target-create") target.failAfterCreate = true;
      if (failure === "target-resume") target.failAfterResume = true;
      await expect(coordinator.migrate(input)).rejects.toThrow("simulated response loss");
      expect((await repository.recoverableMigrations())).toHaveLength(1);
      const [recovered] = await coordinator.recover();
      expect(recovered?.state).toBe("committed");
      expect((await source.getJob("default", "job-1")).enabled).toBe(false);
      expect(await target.listJobs()).toHaveLength(1);
      expect((await target.listJobs())[0]?.enabled).toBe(true);
    },
  );

  it("rolls a prepared migration back by deleting the target before restoring the source", async () => {
    const { source, target, repository, coordinator, input } = fixture();
    target.failAfterCreate = true;
    await expect(coordinator.migrate(input)).rejects.toThrow();
    const record = (await repository.recoverableMigrations())[0]!;
    expect(record.resumeFrom).toBe("source_paused");
    // Recover the idempotent prepare, then fail activation so rollback has a
    // durable target id to remove.
    target.failAfterResume = true;
    await expect(coordinator.recover()).rejects.toThrow();
    const rolledBack = await coordinator.rollback(input.migrationId);
    expect(rolledBack.state).toBe("rolled_back");
    expect((await source.getJob("default", "job-1")).enabled).toBe(true);
    expect(await target.listJobs()).toEqual([]);
  });

  it("removes a staged target whose creation response was lost before rollback", async () => {
    const { source, target, coordinator, input } = fixture();
    target.failAfterCreate = true;
    await expect(coordinator.migrate(input)).rejects.toThrow("response loss");
    expect(await target.listJobs()).toHaveLength(1);
    expect((await coordinator.rollback(input.migrationId)).state).toBe("rolled_back");
    expect(await target.listJobs()).toEqual([]);
    expect((await source.getJob("default", "job-1")).enabled).toBe(true);
  });

  it("keeps the source paused when target inspection fails during rollback", async () => {
    const { source, target, coordinator, input } = fixture();
    target.failAfterResume = true;
    await expect(coordinator.migrate(input)).rejects.toThrow("response loss");
    expect((await target.listJobs())[0]?.enabled).toBe(true);
    const inspect = vi.spyOn(target, "listJobs").mockRejectedValueOnce(new Error("target unreachable"));
    await expect(coordinator.rollback(input.migrationId)).rejects.toThrow("target unreachable");
    expect((await source.getJob("default", "job-1")).enabled).toBe(false);
    inspect.mockRestore();
    expect((await coordinator.rollback(input.migrationId)).state).toBe("rolled_back");
    expect(await target.listJobs()).toEqual([]);
    expect((await source.getJob("default", "job-1")).enabled).toBe(true);
  });

  it("rejects a mismatched target capability before pausing the source", async () => {
    const { source, repository, input } = fixture();
    const coordinator = new HermesJobMigrationCoordinator({
      source: source as unknown as HermesManagementAdapter,
      repository,
      resolveTarget: async () => ({
        hostDeviceId: "desktop-c",
        harnessId: input.targetHarnessId,
        profileId: "default",
        authorityEpoch: "authority-b",
        management: source as unknown as HermesManagementAdapter,
      }),
    });
    await expect(coordinator.migrate(input)).rejects.toThrow("explicit route");
    expect((await source.getJob("default", "job-1")).enabled).toBe(true);
  });
});
