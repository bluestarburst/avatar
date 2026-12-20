-- The executor-local, pairing, phone-intent and profile tables. There are no
-- migrations: a database of another version is emptied and created again.
-- The replica log's own tables are defined beside the code that owns them.

CREATE TABLE IF NOT EXISTS paired_devices (
    device_id TEXT PRIMARY KEY,
    host_device_id TEXT NOT NULL,
    signing_public_key TEXT NOT NULL,
    paired_at TEXT NOT NULL,
    revoked_at TEXT,
    pairing_epoch TEXT,
    last_seen_at_ms INTEGER,
    record_json TEXT NOT NULL
  );
CREATE TABLE IF NOT EXISTS workspace_metadata (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    schema_version INTEGER NOT NULL CHECK(schema_version > 0),
    host_epoch TEXT NOT NULL,
    host_device_id TEXT,
    created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0)
  );
CREATE TABLE IF NOT EXISTS conversation_harness_sessions (
    conversation_id TEXT NOT NULL,
    adapter_id TEXT NOT NULL,
    harness_kind TEXT NOT NULL CHECK(harness_kind IN ('hermes', 'openclaw')),
    harness_session_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('active', 'recovering', 'unavailable', 'retired')),
    metadata_json TEXT NOT NULL DEFAULT '{}',
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0),
    PRIMARY KEY(conversation_id, adapter_id)
  );
-- Which turns this computer took and how they ended; the turns, replies and
-- states themselves are in the replicated log.
CREATE TABLE IF NOT EXISTS executor_runs (
    run_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    user_message_id TEXT NOT NULL,
    assistant_message_id TEXT NOT NULL,
    requested_by_device_id TEXT NOT NULL,
    adapter_id TEXT,
    harness_kind TEXT NOT NULL CHECK(harness_kind IN ('hermes', 'openclaw')),
    harness_session_id TEXT,
    state TEXT NOT NULL CHECK(state IN (
      'queued', 'running', 'cancelling', 'cancelled',
      'complete', 'error', 'interrupted'
    )),
    queued_at_ms INTEGER NOT NULL CHECK(queued_at_ms >= 0),
    started_at_ms INTEGER,
    finished_at_ms INTEGER,
    error_code TEXT,
    error_message TEXT
  );
CREATE INDEX IF NOT EXISTS executor_runs_recovery
  ON executor_runs(state, queued_at_ms);
CREATE UNIQUE INDEX IF NOT EXISTS executor_runs_one_running_per_conversation
  ON executor_runs(conversation_id)
  WHERE state IN ('running', 'cancelling');
CREATE TABLE IF NOT EXISTS client_workspace_ui_state (
    host_device_id TEXT NOT NULL CHECK(length(host_device_id) BETWEEN 1 AND 128),
    host_epoch TEXT NOT NULL CHECK(length(host_epoch) BETWEEN 1 AND 128),
    active_conversation_id TEXT,
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0),
    PRIMARY KEY(host_device_id, host_epoch)
  ) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS client_workspace_drafts (
    host_device_id TEXT NOT NULL CHECK(length(host_device_id) BETWEEN 1 AND 128),
    host_epoch TEXT NOT NULL CHECK(length(host_epoch) BETWEEN 1 AND 128),
    conversation_id TEXT NOT NULL CHECK(length(conversation_id) BETWEEN 1 AND 128),
    draft_text TEXT NOT NULL CHECK(length(draft_text) <= 262144),
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0),
    PRIMARY KEY(host_device_id, host_epoch, conversation_id)
  ) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS client_workspace_signed_outbox (
    host_device_id TEXT NOT NULL CHECK(length(host_device_id) BETWEEN 1 AND 128),
    host_epoch TEXT NOT NULL CHECK(length(host_epoch) BETWEEN 1 AND 128),
    command_id TEXT NOT NULL CHECK(length(command_id) BETWEEN 1 AND 128),
    conversation_id TEXT NOT NULL CHECK(length(conversation_id) BETWEEN 1 AND 128),
    expected_action TEXT NOT NULL CHECK(length(expected_action) BETWEEN 1 AND 128),
    subject_digest TEXT NOT NULL CHECK(length(subject_digest) = 64),
    record_json TEXT NOT NULL CHECK(length(record_json) <= 1048576),
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0),
    PRIMARY KEY(host_device_id, host_epoch, command_id)
  ) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS client_workspace_signed_outbox_conversation
  ON client_workspace_signed_outbox(host_device_id, host_epoch, conversation_id);
CREATE TABLE IF NOT EXISTS assistant_harness_lineage (
    record_id TEXT PRIMARY KEY CHECK(length(record_id) BETWEEN 1 AND 128),
    logical_assistant_id TEXT NOT NULL CHECK(length(logical_assistant_id) BETWEEN 1 AND 128),
    conversation_id TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0),
    record_json TEXT NOT NULL CHECK(length(record_json) <= 65536)
  );
CREATE INDEX IF NOT EXISTS assistant_harness_lineage_identity_created
  ON assistant_harness_lineage(logical_assistant_id, created_at_ms, record_id);
CREATE TABLE IF NOT EXISTS assistant_compaction_checkpoints (
    record_id TEXT PRIMARY KEY CHECK(length(record_id) BETWEEN 1 AND 128),
    logical_assistant_id TEXT NOT NULL CHECK(length(logical_assistant_id) BETWEEN 1 AND 128),
    conversation_id TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0),
    record_json TEXT NOT NULL CHECK(length(record_json) <= 65536)
  );
CREATE INDEX IF NOT EXISTS assistant_compaction_identity_created
  ON assistant_compaction_checkpoints(logical_assistant_id, created_at_ms, record_id);
CREATE TABLE IF NOT EXISTS assistant_memory_provider_status (
    logical_assistant_id TEXT PRIMARY KEY CHECK(length(logical_assistant_id) BETWEEN 1 AND 128),
    provider_id TEXT NOT NULL CHECK(length(provider_id) BETWEEN 1 AND 128),
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0),
    status_json TEXT NOT NULL CHECK(length(status_json) <= 65536)
  );
CREATE TABLE IF NOT EXISTS replica_profile_templates (
    workspace_id TEXT NOT NULL, template_id TEXT NOT NULL,
    clock_json TEXT NOT NULL, event_json TEXT NOT NULL,
    PRIMARY KEY(workspace_id, template_id)
  ) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS replica_profile_migration (
    workspace_id TEXT NOT NULL, device_id TEXT NOT NULL,
    PRIMARY KEY(workspace_id, device_id)
  ) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS replica_profile_materialized (
    workspace_id TEXT NOT NULL, device_id TEXT NOT NULL, template_id TEXT NOT NULL,
    PRIMARY KEY(workspace_id, device_id, template_id)
  ) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS replica_cloud_providers (
    workspace_id TEXT NOT NULL, provider_id TEXT NOT NULL,
    clock_json TEXT NOT NULL, event_json TEXT NOT NULL,
    PRIMARY KEY(workspace_id, provider_id)
  ) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS replica_model_configs (
    workspace_id TEXT NOT NULL, config_id TEXT NOT NULL,
    clock_json TEXT NOT NULL, event_json TEXT NOT NULL,
    PRIMARY KEY(workspace_id, config_id)
  ) WITHOUT ROWID;
