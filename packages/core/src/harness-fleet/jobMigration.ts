import { jobMigrationSchema, type JobMigration } from "./protocol.js";

export interface JobMigrationRepository {
  loadMigration(migrationId: string): Promise<JobMigration | undefined>;
  saveMigration(migration: JobMigration): Promise<void>;
  recoverableMigrations(): Promise<JobMigration[]>;
}

export class InMemoryJobMigrationRepository implements JobMigrationRepository {
  private readonly records = new Map<string, JobMigration>();

  async loadMigration(migrationId: string): Promise<JobMigration | undefined> {
    const value = this.records.get(migrationId);
    return value ? structuredClone(value) : undefined;
  }

  async saveMigration(value: JobMigration): Promise<void> {
    const migration = jobMigrationSchema.parse(value);
    const current = this.records.get(migration.migrationId);
    if (current && migration.revision < current.revision) {
      throw new Error("Job migration revision moved backwards.");
    }
    if (current && migration.createdAt !== current.createdAt) {
      throw new Error("Job migration identity was reused with a different creation time.");
    }
    this.records.set(migration.migrationId, structuredClone(migration));
  }

  async recoverableMigrations(): Promise<JobMigration[]> {
    return [...this.records.values()]
      .filter((migration) => !["committed", "rolled_back"].includes(migration.state))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      .map((migration) => structuredClone(migration));
  }
}
