// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  conversationDiagnosticsFailureMessage,
  type ConversationWorkspaceDiagnostics,
} from "@assistant/core/conversation";
import { ConversationDiagnosticsPanel } from "../src/components/ConversationDiagnosticsPanel.js";

afterEach(cleanup);

describe("desktop conversation diagnostics", () => {
  it("shows owner-safe recovery state and requires an explicit export action", async () => {
    const onExport = vi.fn();
    render(
      <ConversationDiagnosticsPanel
        diagnostics={diagnostics({
          health: "read_only",
          failureCode: "database_full",
          storageFullCount: 2,
        })}
        onRefresh={vi.fn()}
        onExport={onExport}
        onRetryRecovery={vi.fn()}
      />,
    );

    expect(screen.getByText("read only")).toBeTruthy();
    expect(screen.getByText(/existing data remains read-only/i)).toBeTruthy();
    expect(screen.queryByText("sensitive conversation")).toBeNull();
    await userEvent.click(screen.getByRole("button", {
      name: "Export redacted diagnostics",
    }));
    expect(onExport).toHaveBeenCalledTimes(1);
  });

  it("never renders native error text that can contain paths or credentials", () => {
    const nativeError =
      "SQLITE_IOERR /Users/private/assistant.sqlite token=super-secret";
    render(
      <ConversationDiagnosticsPanel
        error={conversationDiagnosticsFailureMessage("load")}
        onRefresh={vi.fn()}
        onExport={vi.fn()}
        onRetryRecovery={vi.fn()}
      />,
    );
    expect(screen.queryByText(nativeError)).toBeNull();
    expect(document.body.textContent).not.toContain("/Users/private");
    expect(document.body.textContent).not.toContain("super-secret");
    expect(screen.getByRole("alert").textContent).toMatch(
      /temporarily unavailable/i,
    );
  });

  it.each([
    ["database_corrupt", "database integrity failure"],
    ["migration_failed", "migration failed"],
  ] as const)("renders the fixed %s recovery state without native detail", (failureCode, label) => {
    const rawNativeDetail =
      "SQLITE_NOTADB /Users/private/conversations.sqlite3 table=secret_messages";
    render(
      <ConversationDiagnosticsPanel
        diagnostics={diagnostics({
          health: "read_only",
          migrationState: "failed",
          migrationStep: failureCode === "migration_failed" ? "apply_migrations" : "verify_pre_migration",
          failureCode,
        })}
        onRefresh={vi.fn()}
        onExport={vi.fn()}
        onRetryRecovery={vi.fn()}
      />,
    );
    expect(screen.getByText(new RegExp(label, "i"))).toBeTruthy();
    expect(document.body.textContent).not.toContain(rawNativeDetail);
    expect(document.body.textContent).not.toContain("/Users/private");
    expect(document.body.textContent).not.toContain("secret_messages");
  });
});

function diagnostics(
  database: Partial<ConversationWorkspaceDiagnostics["database"]> = {},
): ConversationWorkspaceDiagnostics {
  return {
    diagnosticsVersion: 1,
    capturedAt: "2026-07-26T12:00:00.000Z",
    repositoryMode: "host",
    database: {
      schemaVersion: 6,
      health: "healthy",
      quickCheckOk: true,
      migrationState: "current",
      migrationStep: null,
      failureCode: "none",
      queryLatency: {
        under5Ms: 1,
        under20Ms: 0,
        under100Ms: 0,
        under500Ms: 0,
        atLeast500Ms: 0,
      },
      busyCount: 0,
      storageFullCount: 0,
      ...database,
    },
    synchronization: {
      currentCursor: "10",
      oldestRetainedCursor: "1",
      cursorLag: null,
      retainedSnapshotCount: 0,
      retainedSnapshotBytes: 0,
      snapshotCreatedCount: 1,
      snapshotRejectedCount: 0,
      duplicateCommandCount: 0,
    },
    outbox: { pending: 0, leased: 0, retryScheduled: 0, deadLetter: 0 },
    clientProjection: null,
    recentEvents: [],
  };
}
