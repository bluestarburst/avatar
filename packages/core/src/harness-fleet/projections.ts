import {
  harnessDescriptorSchema,
  hermesJobSchema,
  jobMigrationSchema,
  type HarnessDescriptor,
  type HarnessEventEnvelope,
  type HermesJob,
  type JobMigration,
} from "./protocol.js";

export interface HarnessFleetProjection {
  cursor?: string;
  harnesses: Record<string, HarnessDescriptor>;
  jobs: Record<string, HermesJob>;
  migrations: Record<string, JobMigration>;
  harnessEventSequences?: Record<string, number>;
  jobEventSequences?: Record<string, number>;
  runs: Record<string, {
    harnessId: string;
    jobId?: string;
    status: "running" | "completed" | "failed";
    sequence: number;
    payload?: unknown;
  }>;
}

export const EMPTY_HARNESS_FLEET_PROJECTION: HarnessFleetProjection = { harnesses: {}, jobs: {}, migrations: {}, jobEventSequences: {}, runs: {} };

export function reduceHarnessFleetEvent(state: HarnessFleetProjection, event: HarnessEventEnvelope): HarnessFleetProjection {
  const next = structuredClone(state);
  next.migrations ??= {};
  next.cursor = event.cursor;
  if (event.event === "fleet.changed") {
    const harness = harnessDescriptorSchema.parse(event.payload);
    if (harness.harnessId !== event.harnessId || harness.authorityEpoch !== event.authorityEpoch) return state;
    const current = next.harnesses[harness.harnessId];
    const priorSequence = next.harnessEventSequences?.[harness.harnessId] ?? -1;
    if (event.sequence > priorSequence && (!current || harness.revision >= current.revision)) {
      next.harnesses[harness.harnessId] = harness;
      next.harnessEventSequences = { ...next.harnessEventSequences, [harness.harnessId]: event.sequence };
    }
  } else if (event.event === "fleet.removed") {
    const current = next.harnesses[event.harnessId];
    const priorSequence = next.harnessEventSequences?.[event.harnessId] ?? -1;
    if ((!current || current.authorityEpoch === event.authorityEpoch) && event.sequence > priorSequence) {
      delete next.harnesses[event.harnessId];
      next.harnessEventSequences = { ...next.harnessEventSequences, [event.harnessId]: event.sequence };
    }
  } else if (event.event === "job.changed") {
    const job = hermesJobSchema.parse(event.payload);
    const priorSequence = next.jobEventSequences?.[job.jobId] ?? -1;
    if (event.sequence > priorSequence) {
      next.jobs[job.jobId] = job;
      next.jobEventSequences = { ...next.jobEventSequences, [job.jobId]: event.sequence };
    }
  } else if (event.event === "job.deleted" && event.jobId) {
    const priorSequence = next.jobEventSequences?.[event.jobId] ?? -1;
    if (event.sequence > priorSequence) {
      delete next.jobs[event.jobId];
      next.jobEventSequences = { ...next.jobEventSequences, [event.jobId]: event.sequence };
    }
  } else if (event.event === "job.migration.changed") {
    const migration = jobMigrationSchema.parse(event.payload);
    const current = next.migrations[migration.migrationId];
    if (!current || migration.revision > current.revision) {
      next.migrations[migration.migrationId] = migration;
    }
  } else if (event.runId && ["run.started", "run.progress", "run.completed", "run.failed"].includes(event.event)) {
    const current = next.runs[event.runId];
    if (!current || event.sequence > current.sequence) {
      next.runs[event.runId] = {
        harnessId: event.harnessId,
        jobId: event.jobId,
        status: event.event === "run.completed" ? "completed" : event.event === "run.failed" ? "failed" : "running",
        sequence: event.sequence,
        payload: event.payload,
      };
    }
  }
  return next;
}
