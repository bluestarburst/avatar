import { AlertTriangle, CheckCircle2, Download, RefreshCw } from "lucide-react";
import type {
  ConversationMigrationStep,
  ConversationWorkspaceDiagnostics,
} from "@assistant/core/conversation";
import { Button, Notice, StatusText } from "../design/index.js";

export interface ConversationDiagnosticsPanelProps {
  diagnostics?: ConversationWorkspaceDiagnostics;
  loading?: boolean;
  exporting?: boolean;
  recovering?: boolean;
  error?: string;
  onRefresh(): void;
  onExport(): void;
  onRetryRecovery(): void;
}

const MIGRATION_LABELS: Record<ConversationMigrationStep, string> = {
  open_database: "Opening database",
  read_schema_version: "Reading schema version",
  verify_pre_migration: "Checking database before migration",
  create_backup: "Creating migration backup",
  apply_migrations: "Applying migrations",
  migrate_client_projection: "Migrating client projection",
  migrate_legacy_sessions: "Migrating legacy sessions",
  verify_post_migration: "Checking migrated database",
  secure_permissions: "Securing database permissions",
};

export function ConversationDiagnosticsPanel({
  diagnostics,
  loading = false,
  exporting = false,
  recovering = false,
  error,
  onRefresh,
  onExport,
  onRetryRecovery,
}: ConversationDiagnosticsPanelProps) {
  const safeToWrite = diagnostics?.database.health === "healthy";
  const StatusIcon = safeToWrite ? CheckCircle2 : AlertTriangle;

  return (
    <section
      aria-label="Conversation diagnostics"
      className="grid min-w-0 gap-3"
    >
      <header className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm text-muted-foreground">
            Local owner-only counters and bounded operational events. Exports never include conversation or credential data.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label="Refresh conversation diagnostics"
          disabled={loading}
          onClick={onRefresh}
        >
          <RefreshCw
            className={`size-4 ${loading ? "motion-safe:animate-spin" : ""}`}
            aria-hidden="true"
          />
        </Button>
      </header>

      {error ? (
        <Notice variant="error">{error}</Notice>
      ) : null}

      {diagnostics ? (
        <>
          <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg border border-border bg-secondary px-3 py-2.5 text-sm">
            <StatusIcon
              className={`size-4 ${safeToWrite ? "text-success-foreground" : "text-warning-foreground"}`}
              aria-hidden="true"
            />
            <strong className="font-medium capitalize">{diagnostics.database.health.replace("_", " ")}</strong>
            <span className="text-muted-foreground">
              · schema {diagnostics.database.schemaVersion}
              {diagnostics.database.migrationStep
                ? ` · ${MIGRATION_LABELS[diagnostics.database.migrationStep]}`
                : ""}
            </span>
          </div>

          <dl className="grid grid-cols-3 gap-2 text-sm">
            <Metric label="Cursor" value={diagnostics.synchronization.currentCursor} />
            <Metric label="Cursor lag" value={diagnostics.synchronization.cursorLag ?? "n/a"} />
            <Metric label="Pending outbox" value={diagnostics.outbox.pending} />
            <Metric label="Dead letter" value={diagnostics.outbox.deadLetter} />
            <Metric label="SQLite busy" value={diagnostics.database.busyCount} />
            <Metric label="Storage full" value={diagnostics.database.storageFullCount} />
            <Metric label="Snapshots" value={diagnostics.synchronization.retainedSnapshotCount} />
            <Metric label="Duplicates" value={diagnostics.synchronization.duplicateCommandCount} />
            <Metric label="Recent events" value={diagnostics.recentEvents.length} />
          </dl>

          {diagnostics.database.failureCode !== "none" ? (
            <Notice variant="warning" role="status">
              Durable writes are unavailable: {failureLabel(diagnostics.database.failureCode)}.
              Existing data remains read-only while you resolve the storage problem.
            </Notice>
          ) : null}

          {["low_storage", "database_full"].includes(
            diagnostics.database.failureCode,
          ) ? (
            <Button
              type="button"
              variant="outline"
              className="w-full"
              disabled={recovering}
              onClick={onRetryRecovery}
            >
              <RefreshCw
                className={`size-4 ${recovering ? "motion-safe:animate-spin" : ""}`}
                aria-hidden="true"
              />
              {recovering ? "Checking storage" : "Retry writable storage"}
            </Button>
          ) : null}

          <Button
            type="button"
            variant="outline"
            className="w-full"
            disabled={exporting}
            onClick={onExport}
          >
            <Download className="size-4" aria-hidden="true" />
            {exporting ? "Preparing safe export" : "Export redacted diagnostics"}
          </Button>
        </>
      ) : !error ? (
        <StatusText className="text-sm">
          {loading ? "Loading diagnostics…" : "Diagnostics are not available yet."}
        </StatusText>
      ) : null}
    </section>
  );
}

function Metric({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="min-w-0 rounded-lg border border-border px-3 py-2">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 truncate font-medium tabular-nums">{value}</dd>
    </div>
  );
}

function failureLabel(
  code: ConversationWorkspaceDiagnostics["database"]["failureCode"],
): string {
  switch (code) {
    case "database_busy": return "database busy";
    case "database_corrupt": return "database integrity failure";
    case "database_full": return "database full";
    case "low_storage": return "low storage";
    case "migration_failed": return "migration failed";
    case "newer_schema": return "newer database schema";
    case "io_error": return "storage I/O error";
    case "none": return "none";
  }
}
