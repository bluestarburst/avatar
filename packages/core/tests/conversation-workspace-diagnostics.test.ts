import { describe, expect, it } from "vitest";
import {
  conversationDiagnosticsFailureMessage,
  parseConversationWorkspaceDiagnostics,
  serializeConversationWorkspaceDiagnostics,
  type ConversationWorkspaceDiagnostics,
} from "../src/conversation/workspaceDiagnostics.js";

function fixture(): ConversationWorkspaceDiagnostics {
  return {
    diagnosticsVersion: 1,
    capturedAt: "2026-07-26T12:00:00.000Z",
    repositoryMode: "host",
    database: {
      schemaVersion: 5,
      health: "healthy",
      quickCheckOk: true,
      migrationState: "current",
      migrationStep: null,
      failureCode: "none",
      queryLatency: {
        under5Ms: 12,
        under20Ms: 2,
        under100Ms: 0,
        under500Ms: 0,
        atLeast500Ms: 0,
      },
      busyCount: 0,
      storageFullCount: 0,
    },
    synchronization: {
      currentCursor: "42",
      oldestRetainedCursor: "1",
      cursorLag: null,
      retainedSnapshotCount: 1,
      retainedSnapshotBytes: 1_024,
      snapshotCreatedCount: 1,
      snapshotRejectedCount: 0,
      duplicateCommandCount: 2,
    },
    outbox: {
      pending: 1,
      leased: 0,
      retryScheduled: 0,
      deadLetter: 0,
    },
    clientProjection: null,
    recentEvents: [
      {
        kind: "migration",
        occurredAt: "2026-07-26T12:00:00.000Z",
        step: "secure_permissions",
        outcome: "succeeded",
        count: 1,
      },
      {
        kind: "query_latency",
        occurredAt: "2026-07-26T12:00:00.001Z",
        bucket: "under_5_ms",
        count: 1,
      },
    ],
  };
}

describe("conversation workspace diagnostics", () => {
  it("accepts and serializes only the fixed redacted operational contract", () => {
    const parsed = parseConversationWorkspaceDiagnostics(fixture());
    const exported = serializeConversationWorkspaceDiagnostics(parsed);
    expect(exported.endsWith("\n")).toBe(true);
    expect(JSON.parse(exported)).toEqual(parsed);
    expect(exported).not.toContain("prompt");
    expect(exported).not.toContain("message");
  });

  it.each([
    ["prompt", "sensitive"],
    ["transcript", "sensitive"],
    ["textContent", "sensitive"],
    ["signing_key", "sensitive"],
    ["apiToken", "sensitive"],
    ["credentialStore", "sensitive"],
    ["toolPayload", { arguments: { path: "/private" } }],
    ["fabricArguments", { path: "/private" }],
    ["fabricResults", { ok: true }],
    ["microphoneAudio", [0.1, 0.2]],
    ["audio", [0.1, 0.2]],
  ])("rejects forbidden nested field %s before schema parsing", (key, child) => {
    const input = fixture() as unknown as Record<string, unknown>;
    input.extra = { nested: { [key]: child } };
    expect(() => parseConversationWorkspaceDiagnostics(input)).toThrow(
      /forbidden field/i,
    );
  });

  it("rejects unknown fields and unbounded or malformed counters", () => {
    expect(() =>
      parseConversationWorkspaceDiagnostics({
        ...fixture(),
        database: {
          ...fixture().database,
          busyCount: -1,
        },
      }),
    ).toThrow();
    expect(() =>
      parseConversationWorkspaceDiagnostics({
        ...fixture(),
        unexpected: true,
      }),
    ).toThrow();
    expect(() =>
      parseConversationWorkspaceDiagnostics({
        ...fixture(),
        database: {
          ...fixture().database,
          migrationState: "failed",
          migrationStep: "/Users/owner/private.sqlite3",
        },
      }),
    ).toThrow();
  });

  it("bounds recent operational events and rejects content-shaped trace fields", () => {
    expect(() =>
      parseConversationWorkspaceDiagnostics({
        ...fixture(),
        recentEvents: Array.from({ length: 129 }, () => ({
          kind: "snapshot_created",
          occurredAt: "2026-07-26T12:00:00.000Z",
          count: 1,
        })),
      }),
    ).toThrow();
    expect(() =>
      parseConversationWorkspaceDiagnostics({
        ...fixture(),
        recentEvents: [{
          kind: "query_latency",
          occurredAt: "2026-07-26T12:00:00.000Z",
          bucket: "under_5_ms",
          count: 1,
          message: "private transcript",
        }],
      }),
    ).toThrow(/forbidden field/i);
  });

  it("maps native failures to fixed messages without reflecting their content", () => {
    const nativeFailure =
      "open /Users/private/conversations.sqlite3 failed token=super-secret";
    const message = conversationDiagnosticsFailureMessage("load");
    expect(message).not.toContain(nativeFailure);
    expect(message).not.toContain("/Users/private");
    expect(message).not.toContain("super-secret");
  });
});
