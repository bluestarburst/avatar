import {
  hermesJobHasNonPromptSource,
  jobMigrationSchema,
  type HermesJob,
  type JobMigration,
  type JobMigrationRepository,
} from "@assistant/core/harness-fleet";
import type { HermesManagementAdapter } from "./managementAdapter.js";

export interface HermesJobMigrationTarget {
  hostDeviceId: string;
  harnessId: string;
  profileId: string;
  authorityEpoch: string;
  management: HermesManagementAdapter;
}

export interface HermesJobMigrationInput {
  migrationId: string;
  sourceHarnessId: string;
  sourceProfileId: string;
  sourceJobId: string;
  expectedSourceRevision: number;
  targetHostDeviceId: string;
  targetHarnessId: string;
  targetProfileId: string;
  targetAuthorityEpoch: string;
}

export interface HermesJobMigrationCoordinatorOptions {
  source: HermesManagementAdapter;
  repository: JobMigrationRepository;
  resolveTarget(input: HermesJobMigrationInput): Promise<HermesJobMigrationTarget>;
  now?: () => Date;
}

/**
 * Durable, explicit cron migration. The source is paused before the target is
 * prepared and the target remains paused until the final commit. A crash can
 * therefore leave zero schedulers enabled, never two.
 */
export class HermesJobMigrationCoordinator {
  private lane: Promise<void> = Promise.resolve();
  private readonly now: () => Date;

  constructor(private readonly options: HermesJobMigrationCoordinatorOptions) {
    this.now = options.now ?? (() => new Date());
  }

  migrate(input: HermesJobMigrationInput): Promise<JobMigration> {
    return this.serialize(() => this.migrateOnce(input));
  }

  rollback(migrationId: string): Promise<JobMigration> {
    return this.serialize(() => this.rollbackOnce(migrationId));
  }

  async recover(): Promise<JobMigration[]> {
    const results: JobMigration[] = [];
    for (const migration of await this.options.repository.recoverableMigrations()) {
      if (migration.state === "rolling_back") {
        results.push(await this.rollback(migration.migrationId));
      } else {
        results.push(await this.migrate(inputFromRecord(migration)));
      }
    }
    return results;
  }

  private async migrateOnce(input: HermesJobMigrationInput): Promise<JobMigration> {
    let migration = await this.options.repository.loadMigration(input.migrationId);
    if (!migration) {
      const sourceJob = await this.options.source.getJob(input.sourceProfileId, input.sourceJobId);
      if (sourceJob.harnessId !== input.sourceHarnessId) throw new Error("Migration source harness does not own the job.");
      if (sourceJob.revision !== input.expectedSourceRevision) throw new Error("Migration source job has a stale revision.");
      if (!sourceJob.enabled) throw new Error("Migration source job must be enabled before an explicit move.");
      assertPortableJob(sourceJob);
      const timestamp = this.now().toISOString();
      migration = jobMigrationSchema.parse({
        migrationId: input.migrationId,
        sourceHarnessId: input.sourceHarnessId,
        sourceProfileId: input.sourceProfileId,
        sourceJobId: input.sourceJobId,
        targetHarnessId: input.targetHarnessId,
        targetHostDeviceId: input.targetHostDeviceId,
        targetProfileId: input.targetProfileId,
        targetAuthorityEpoch: input.targetAuthorityEpoch,
        state: "requested",
        revision: 0,
        sourceJob,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      await this.options.repository.saveMigration(migration);
    } else {
      assertSameMigration(migration, input);
      if (migration.state === "committed" || migration.state === "rolled_back") return migration;
      assertPortableJob(migration.sourceJob);
      if (migration.state === "failed" && migration.resumeFrom) {
        migration = await this.advance(migration, migration.resumeFrom, { failureCode: undefined, resumeFrom: undefined });
      }
    }

    try {
      const target = await this.resolveExactTarget(input);
      if (migration.state === "requested") {
        const canonical = await this.options.source.getJob(migration.sourceProfileId, migration.sourceJobId);
        assertSameDefinition(migration.sourceJob, canonical);
        const paused = canonical.enabled
          ? await this.options.source.pauseJob(migration.sourceProfileId, migration.sourceJobId, canonical.revision)
          : canonical;
        if (paused.enabled) throw new Error("Hermes source job did not pause.");
        migration = await this.advance(migration, "source_paused", { pausedSourceRevision: paused.revision });
      }

      if (migration.state === "source_paused") {
        const pausedMigration = migration;
        const stagingName = migrationStagingName(pausedMigration);
        const candidates = (await target.management.listJobs(target.profileId))
          .filter((job) => preparedTargetMatches(pausedMigration, job, stagingName));
        if (candidates.length > 1) {
          throw new Error("Hermes returned multiple jobs for one migration staging identity.");
        }
        let prepared = candidates[0] ?? await target.management.createJob(target.profileId, {
          name: stagingName,
          prompt: pausedMigration.sourceJob.prompt,
          schedule: pausedMigration.sourceJob.schedule.expression,
          timezone: pausedMigration.sourceJob.schedule.timezone,
          enabled: false,
          idempotencyKey: `job-migration:${pausedMigration.migrationId}`,
        });
        if (prepared.enabled) {
          prepared = await target.management.pauseJob(target.profileId, prepared.jobId, prepared.revision);
        }
        assertPreparedTargetDefinition(pausedMigration, prepared);
        if (prepared.enabled) throw new Error("Hermes migration target was not prepared paused.");
        migration = await this.advance(migration, "target_prepared", {
          targetJobId: prepared.jobId,
          targetJobRevision: prepared.revision,
        });
      }

      if (migration.state === "target_prepared") {
        let targetJob = await target.management.getJob(target.profileId, requiredTargetJobId(migration));
        if (!targetJob.enabled && targetJob.name === migrationStagingName(migration)) {
          targetJob = await target.management.updateJob(
            target.profileId,
            targetJob.jobId,
            targetJob.revision,
            { name: migration.sourceJob.name },
          );
        }
        assertTargetDefinition(migration, targetJob);
        const committed = targetJob.enabled
          ? targetJob
          : await target.management.resumeJob(target.profileId, targetJob.jobId, targetJob.revision);
        if (!committed.enabled) throw new Error("Hermes migration target did not become active.");
        migration = await this.advance(migration, "committed", {
          targetJobRevision: committed.revision,
          failureCode: undefined,
          resumeFrom: undefined,
        });
      }
      return migration;
    } catch (error) {
      const resumable = migration.state === "requested"
        || migration.state === "source_paused"
        || migration.state === "target_prepared"
        ? migration.state
        : undefined;
      if (resumable) {
        await this.advance(migration, "failed", {
          failureCode: safeFailureCode(error),
          resumeFrom: resumable,
        });
      }
      throw error;
    }
  }

  private async rollbackOnce(migrationId: string): Promise<JobMigration> {
    let migration = await this.options.repository.loadMigration(migrationId);
    if (!migration) throw new Error("Job migration does not exist.");
    if (migration.state === "committed") throw new Error("Committed job migration cannot be rolled back automatically.");
    if (migration.state === "rolled_back") return migration;
    if (migration.state !== "rolling_back") {
      migration = await this.advance(migration, "rolling_back", { failureCode: undefined, resumeFrom: undefined });
    }
    const target = await this.resolveExactTarget(inputFromRecord(migration));
    // A failed lookup is not proof of absence: resuming the source while an
    // unreachable target is active would run the task on both hosts. A
    // successful canonical listing also handles a lost delete response.
    const candidates = (await target.management.listJobs(target.profileId)).filter((job) =>
      migration.targetJobId ? job.jobId === migration.targetJobId
        : preparedTargetMatches(migration, job, migrationStagingName(migration)));
    if (candidates.length > 1) throw new Error("Hermes returned multiple migration rollback targets.");
    const targetJob = candidates[0];
    if (targetJob) {
      if (targetJob.enabled) {
        await target.management.pauseJob(target.profileId, targetJob.jobId, targetJob.revision);
      }
      const paused = await target.management.getJob(target.profileId, targetJob.jobId);
      await target.management.deleteJob(target.profileId, paused.jobId, paused.revision);
    }
    const source = await this.options.source.getJob(migration.sourceProfileId, migration.sourceJobId);
    assertSameDefinition(migration.sourceJob, source);
    const restored = source.enabled
      ? source
      : await this.options.source.resumeJob(migration.sourceProfileId, source.jobId, source.revision);
    if (!restored.enabled) throw new Error("Hermes migration rollback did not restore the source scheduler.");
    return this.advance(migration, "rolled_back", { pausedSourceRevision: restored.revision });
  }

  private async resolveExactTarget(input: HermesJobMigrationInput): Promise<HermesJobMigrationTarget> {
    const target = await this.options.resolveTarget(input);
    if (
      target.hostDeviceId !== input.targetHostDeviceId
      || target.harnessId !== input.targetHarnessId
      || target.profileId !== input.targetProfileId
      || target.authorityEpoch !== input.targetAuthorityEpoch
    ) {
      throw new Error("Job migration target capability does not match the explicit route.");
    }
    if (target.harnessId === input.sourceHarnessId) throw new Error("Job migration requires a different target harness.");
    return target;
  }

  private async advance(
    migration: JobMigration,
    state: JobMigration["state"],
    patch: Partial<JobMigration>,
  ): Promise<JobMigration> {
    const next = jobMigrationSchema.parse({
      ...migration,
      ...patch,
      state,
      revision: migration.revision + 1,
      updatedAt: this.now().toISOString(),
    });
    await this.options.repository.saveMigration(next);
    return next;
  }

  private async serialize<T>(operation: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prior = this.lane;
    this.lane = new Promise<void>((resolve) => { release = resolve; });
    await prior;
    try { return await operation(); }
    finally { release(); }
  }
}

function inputFromRecord(migration: JobMigration): HermesJobMigrationInput {
  return {
    migrationId: migration.migrationId,
    sourceHarnessId: migration.sourceHarnessId,
    sourceProfileId: migration.sourceProfileId,
    sourceJobId: migration.sourceJobId,
    expectedSourceRevision: migration.sourceJob.revision,
    targetHostDeviceId: migration.targetHostDeviceId,
    targetHarnessId: migration.targetHarnessId,
    targetProfileId: migration.targetProfileId,
    targetAuthorityEpoch: migration.targetAuthorityEpoch,
  };
}

function assertSameMigration(migration: JobMigration, input: HermesJobMigrationInput): void {
  const expected = inputFromRecord(migration);
  for (const key of Object.keys(expected) as Array<keyof HermesJobMigrationInput>) {
    if (expected[key] !== input[key]) throw new Error("Job migration id was reused with different intent.");
  }
}

function assertSameDefinition(expected: HermesJob, actual: HermesJob): void {
  if (
    expected.name !== actual.name
    || expected.prompt !== actual.prompt
    || expected.script !== actual.script
    || expected.noAgent !== actual.noAgent
    || JSON.stringify(expected.skills ?? []) !== JSON.stringify(actual.skills ?? [])
    || expected.schedule.kind !== actual.schedule.kind
    || expected.schedule.expression !== actual.schedule.expression
    || expected.schedule.timezone !== actual.schedule.timezone
  ) {
    throw new Error("Hermes job changed during migration.");
  }
}

function assertPortableJob(job: HermesJob): void {
  if (hermesJobHasNonPromptSource(job)) {
    throw new Error("Hermes skill and script tasks cannot be moved until their source is available on the target host.");
  }
}

function assertTargetDefinition(migration: JobMigration, actual: HermesJob): void {
  assertSameDefinition(migration.sourceJob, actual);
  if (actual.harnessId !== migration.targetHarnessId) throw new Error("Hermes created the migration job on the wrong target harness.");
}

function assertPreparedTargetDefinition(migration: JobMigration, actual: HermesJob): void {
  if (actual.name !== migrationStagingName(migration)) {
    throw new Error("Hermes migration staging identity changed.");
  }
  const expected = { ...migration.sourceJob, name: actual.name };
  assertSameDefinition(expected, actual);
  if (actual.harnessId !== migration.targetHarnessId) throw new Error("Hermes created the migration job on the wrong target harness.");
}

function preparedTargetMatches(migration: JobMigration, actual: HermesJob, stagingName: string): boolean {
  try {
    assertPreparedTargetDefinition(migration, { ...actual, name: stagingName === actual.name ? actual.name : "" });
    return actual.name === stagingName;
  } catch {
    return false;
  }
}

function migrationStagingName(migration: JobMigration): string {
  const suffix = ` [move:${migration.migrationId}]`;
  return `${migration.sourceJob.name.slice(0, Math.max(1, 200 - suffix.length))}${suffix}`;
}

function requiredTargetJobId(migration: JobMigration): string {
  if (!migration.targetJobId) throw new Error("Job migration target id is missing.");
  return migration.targetJobId;
}

function safeFailureCode(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 128) || "migration_failed";
}
