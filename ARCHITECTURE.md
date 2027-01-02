# Architecture

This describes the code on `main`. Change it in the same pull request as the
behavior it describes. Working rules are in [AGENTS.md](AGENTS.md); test lanes
are in [docs/testing-strategy.md](docs/testing-strategy.md).

## Product shape

- **Avatar** is the one front-end conversation. Its Hermes profile is
  `assistant-companion`, and it cannot be removed. Desktop, mobile and web show the
  same conversation. A desktop runs the Hermes work; phones and browsers are
  controllers.
- There are four built-in profiles, defined in
  `apps/desktop/src/settings/defaultProfileTemplates.ts`: **Avatar**
  (protected), **Research** (`researcher`), **Builder** (`builder`) and
  **Orchestrator** (`orchestrator`).
- **Optional extras.** The desktop character, **Personality** and **Hobbies**
  are off for new users and live in Settings → Character. The two background
  profiles are created only when the user first turns one on
  (`setBackgroundExtra`). While the character is off, Hermes does not offer
  `avatar_motion` and no tool steps are sent to the avatar; while both
  background extras are off, it does not offer `avatar_mind_read` and chats get
  no mood or journal context (`runtime/avatar-extras.json`, `avatar-mode.json`).
- Layout: `packages/core` (conversation protocol, replicated history, device
  enrollment, presentation), `packages/adapters` (Hermes adapter contracts),
  `packages/ui` and `packages/beautiful-ui` (shared UI). Apps: `apps/desktop`
  (Tauri host and controller), `apps/mobile` (Tauri controller),
  `apps/avatar-web` (website) and `apps/firebase/auth-broker` (browser sign-in). Firebase Functions, admission policy, signing and infrastructure live in a separate private repository. The desktop local path mounts without an account session. Hosted development uses the same publishable configuration as installed clients, with an independent development identity.
- **Website.** `apps/avatar-web` is avatar.openrtc.app, one Cloudflare Worker
  of static assets. `/` is the prerendered landing. `/privacy/`, `/terms/` and
  `/support/` are prerendered pages that need no JavaScript; the phone and web
  apps link to them, and the App Store listing requires them. `/app/` is the browser
  controller: the phone's `MobileApp`, built from `apps/mobile` source with the
  site, behind the same account gate and on OpenRTC's browser/WASM runtime
  (`OpenRTC(...)` via `createBrowserOpenRtcClient`, never `openrtc/native` or
  the Tauri bridge). Vite uses `vite-plugin-wasm`, forces
  `VITE_OPENRTC_RUNTIME=browser`, and stubs native OpenRTC entries. Tauri-only
  storage commands have web alternatives (IndexedDB for conversation workspace
  intent; localStorage for enrollment). Replicated history still uses the native
  SQLite store on phone/desktop. The browser controller keeps a simple FIFO warm
  history instead: localStorage shows the last cached turns immediately, then
  `request_recent_history` pulls the newest N turns from the enrolled host and
  trims to that window (`WARM_HISTORY_MAX_TURNS`). Full replica sync and
  replicated turns still need a durable browser store. Desktops skip peer
  conversation subscriptions for `ios`, `android`, and `browser` controllers
  (those verify workspace envelopes against the enrollment host epoch, not the
  account workspace id).
  `public/_headers` gives the landing a strict CSP and lifts it on `/app/*` and
  `/assets/*`; `/app/` is `noindex`. A deployment's Firebase Auth must
  list the site as an authorized domain, and its OpenRTC app's
  `capabilityManifest.allowedOrigins` must include the site's origin (and local
  Vite origins used in development), or browser assertion exchange returns 403. Desktop and web ship without a character model.

## Contributor desktop

The debug launcher selects the app.openrtc.avatar.desktop.dev identifier and a
separate control endpoint. Rust selects the matching namespaced services only
in debug builds. The contributor app skips automatic T3 configuration refresh
and updater registration. Official release builds require the production identity.

## Replicated history

- **Threads.** Each agent has a main thread, `thread:<agentId>` (the agent id
  is the thread id). Each Hermes task or worker has its own thread,
  `thread:<agentId>:task:<taskId>`.
- **Streams.** `account` holds only roster events. `profiles` holds profile
  templates, model configs and `device_runtime_state` snapshots. Each device
  signs only its own runtime state, and the latest HLC per device supplies
  offline settings without credentials or live download progress. Devices run
  different builds, so a reader keeps the runtime-state fields it knows, reads
  a field an older build never wrote as its default
  (`readDeviceRuntimeStateEvent`), and leaves out only a state that still does
  not fit. The native ingress check (`device_runtime_state.rs`) also takes a
  top-level field a newer build added, as long as it does not look like a
  credential, so one new field never stalls an origin's `profiles` stream on
  an older build. Both sides check the same fixture,
  `packages/core/tests/fixtures/device-runtime-snapshot.json`.
  `providers` holds sealed cloud credentials. Every desktop projects that
  list into Hermes (`useSharedCloudProviders`): missing API keys are connected,
  API-key connections that are not in the desired set are disconnected, and
  unmanaged custom endpoints (agent-written peer tunnels such as Edge0) are
  deleted. Local engines Avatar registers (`ollama`, `strata`, `llamacpp`,
  `avatar-llama`, paired loopbacks, and user-registered plug-and-play local
  engines in `runtime/assistant-local-engines.json`) and OAuth stay out of that
  prune.
  Every `thread:<id>` is a stream.
- **Device id and writer id.** A device has one permanent id: its OpenRTC
  installation id (`devices.localId()`). Its signing key, pairings, host epoch
  and settings belong to that id. Nothing in Avatar may create another OpenRTC
  installation to repair its own data, because other devices would see a second
  computer or phone. Each signed log has a separate name, the writer id, in
  `originDeviceId`. A device's first log is named after the device. A later one
  is `<device id>~<suffix>`, signed by the same key (`device_of` in
  `replica_store.rs`, `writerDeviceId` in TypeScript). Roster, access and display
  always use the device. Desktops moved by an older version keep the
  installation that holds their id (`openrtc_installation.rs`).
- **Revocation.** Access is one decision for the whole account. A desktop signs
  `roster_revoke` for a device it unpaired when it syncs the roster.
  `avatar devices revoke` also signs one at once, including for a roster device
  this desktop never paired, such as an id a device used before it kept one
  permanent id. The cuts keep every entry this desktop already accepted from
  that device's logs. "Allow access again" and `avatar devices restore` sign
  `roster_restore`, which lifts the revocation on every device. The newest
  decision wins in any delivery order, and a device cannot restore itself. Every
  desktop keeps its pairing row in step with the decision, so Devices shows a
  device revoked elsewhere as revoked. Enrollment refuses a revoked device with
  the reason, which the phone shows, and never restores it.
- **Logs.** Each origin device writes its own append-only chain per stream.
  Every entry is signed, carries its origin sequence number and the digest of
  the previous entry, and is verified before it is stored. Storage and access
  rules are in `crates/conversation-store/src/replica_store.rs`; the TypeScript
  side is `packages/core/src/conversation/replicated/`.
- **Access.** Enrollment is the only access control. Every enrolled device
  reads and writes every stream. Revocation cuts apply on ingest and on relay.
  Each desktop enrolls every connected desktop it has not paired
  (`desktopsToEnroll` in `apps/desktop/src/deviceEnrollmentHost.ts`), and a
  phone re-confirms its enrollment whenever its host comes online. Its sync
  starts at the same moment and does not wait for the answer, because the host
  checks its own pairing row on every request. If the answer is that the device
  was revoked (`DEVICE_ACCESS_REVOKED`), the phone stops syncing, keeps what it
  had saved, and asks again when the host next comes online. Any other refusal
  means the host could not decide yet and stops nothing. The pairing
  epoch is derived from both signing keys at every enrollment. Desktops also
  correct their stored epochs at startup (`refreshPairingEpochs`), because
  paired desktops never enroll again by themselves and an epoch from an earlier
  key would block every request between them.
  Settings → Devices is one list: the hosted account ledger names the devices
  and OpenRTC presence says how each is doing. Remove takes a device off the
  account, which revokes it on the server; Removed devices restores it. A
  signed-out device has no ledger, so there Remove only forgets an offline
  device on the current device:
  it deletes the local pairing and hides the device until it is online again,
  then it enrolls again with no user steps, unless its access was revoked.
  A phone with no enrolled computer enrolls with its chosen one, or with the
  first computer OpenRTC shows when nothing is chosen. Assistant never deletes OpenRTC
  devices; a deleted OpenRTC projection hides the device from peers.
  Unknown entry kinds are stored and skipped, so one origin's chain never stalls
  on a feature this build does not know.
- **Deleting messages.** A `message_removed` event on `thread:<id>` names
  1–64 message ids. The projection (`project_removing` in
  `replica_projection.rs`) drops those messages on every device, empty
  divergence branches included, and lists them as `removedMessageIds`; the
  turn spine is kept. The host service treats a removed id as recorded, so a
  deleted worker result or Hermes reply is never written again. Four edges
  author it: the message Delete action in the chat on a desktop or the phone, Regenerate on the newest
  failed message, `avatar history remove` (approval-gated for agents) and the
  companion's `avatar_history_remove` tool. Regenerate writes the prompt again as
  a new turn, then removes the failed prompt and reply. A failed reply with no
  answer in it is not a row: its prompt shows one error mark, with the reason and
  Regenerate behind it (`withFailuresOnPrompts` in `DivergenceTranscript.tsx`). Hermes' own session and memories are not changed.
- **Voice calls.** What is said in a call is part of the main thread, so Avatar
  keeps its context, and is marked by id: turns and runs are `call:<callId>:…`,
  and the desktop that hosts the call writes a `call-end:<callId>` system turn
  with its length when the call ends, however it ends (`onEnded` in
  `nativeVoiceSession.ts`). The chat shows one "Voice call lasted …" line in
  their place, which opens the call's own messages (`voiceCalls.ts` in
  `packages/beautiful-ui`; `WorkerStage` on desktop, `MobileVoiceCall` on the
  phone). A call cut off by its host stopping says only "Voice call" until that
  host starts again and ends it at the last thing said
  (`recordUnfinishedVoiceCalls`).
- **Offline.** Devices may write while disconnected, so threads can diverge.
  When peers reconnect they converge. `replica_projection.rs` computes the
  projection deterministically, and the UI shows divergence notices.
- **Restore.** Each device keeps its writer id and authored high-water marks in
  its credential store, next to the signing key
  (`apps/desktop/src-tauri/src/pairing_identity.rs`,
  `apps/mobile/src-tauri/src/pairing_store.rs`). Writing stops when the database
  is behind those marks or names another writer (an older copy), and when a peer
  holds entries or a fork of this device's log that the database lacks
  (`check_restore`, `ingest`). The native `initialize` request then continues in
  a new log, in the same start and with no restart (`renew_writer`): it records
  the new writer in the credential store, writes `writer_retired` with a cut for
  every forked stream, and writes user turns behind a fork again. Old entries
  stay, keep relaying, and come back from peers. When a peer reveals the problem
  while the app runs, `NativeReplicationStore` sends `initialize` again itself.
  Deleting the marks by hand defeats this and makes the device sign a second
  branch of its log.
- **Forks.** On `chain_mismatch` (or a conflicting head on a device's own log) a
  peer reads the origin's chain from the start once. The first conflicting
  entries are kept as signed evidence and that origin's stream stops at the fork
  (`replica_store.rs`). Settings (model configs, profile templates, runtime
  states, providers) are then recomputed from accepted entries only, so a lost
  branch's settings cannot outrank the recovered device's re-authored copies;
  opening a store that already holds a fork does the same
  (`rebuild_forked_settings`). A healthy peer holding signed fork evidence informs the
  conflicting device during normal sync. That device verifies the proof locally
  and renews its writer, which ends the conflict notice in Devices. A
  `writer_retired` counts only from the device that owns the log. What another
  device already received past the fork point is dropped from the transcript.
- **Incomplete turns.** A turn whose history is incomplete is ordered by HLC with the rest and never runs (`replica_projection.rs`).
- **Settled replies.** A reply that is final, cancelled or errored, or whose run
  is over, has no part left `streaming`: the projection settles every part
  (`settle_message` in `replica_projection.rs`), and opening the store rebuilds
  any stored projection that still holds one. A conversation is busy only while
  a run is open or a reply is arriving live (`conversationBusy` in
  `workspaceClient.ts`); the status of a message or part never counts. A live
  reply stops counting once its run is over, its logged reply replaces it, the
  host reports the run settled, or (when the log does not show the run open) 30
  seconds pass without a delta.

## Profiles

- A template has `templateId`, `displayName`, `description`, `instructions`,
  `protected`, `spawnDeviceIds`, `modelConfigId` and `startingTemplate`
  (`replicatedHistoryContract.ts`). Templates replicate on the `profiles`
  stream and are stored on every device.
- Reasoning effort is a per-profile default, not a template field. Avatar
  (`assistant-companion`) uses `low` so speech starts quickly; every other profile
  uses `high` (`reasoning_effort_for` in `hermes_companion.py`). The host writes
  it, with any per-model overrides, before each profile's turn. The optional
  `showThinking` preference only shows model thought chunks in a collapsible
  block above the reply.
  Only Avatar's template accepts `avatarReplyLength`. The host uses it to
  compose the managed chat guidance and requests a refresh of Hermes' saved
  session prompts when the guidance changes. Explicit requests for depth,
  explanation or reading aloud override the preferred length.
- `spawnDeviceIds` lists the computers that may run the profile; empty means any
  enrolled computer. Desktop and mobile prefer the first available permitted
  computer with a configured model, then model order. With no explicit device
  priority, the first reachable model entry selects the computer. Active calls and streams
  keep their host. `modelConfigId` names a shared model config. The built-in
  configs are `default` ("Default") and `performance` ("Performance").
  Avatar uses Default. Other built-ins and new profiles start on Performance.
  The newest write wins on every device, so nothing writes an empty built-in
  config: a computer that has not synced yet would erase the account's own.
  Desktop startup starts Performance from the Qwen4 models in Default, and gives
  a Default saved without entries this computer's best installed model unless
  this computer uses another one's models (`refillEmptyDefault`). Auto setup adds the installed Qwen4
  35B-A3B artifact to Performance without importing Default's cloud providers.
  Missing specialist configs fail at execution instead of borrowing Default. A
  specialist with no usable config shows a "No model is available" notice with a
  Set up model action. `profileModelConfigId` (`profilePriorityHost.ts`) is the one
  place that maps a profile to its config, and only Avatar maps to `default`.
  Voice calls always run on Avatar, so their Start gate and route follow Avatar,
  not the visible thread.
- Each computer picks a profile's model from its config with `chooseRoute`
  (`modelConfigs.ts`). Hermes fits, places and loads llama.cpp models, so
  Assistant does no byte arithmetic before a load: its catalog fit is priced
  on machine capacity, not live free memory. `routeMemory.ts` reads Hermes'
  llama.cpp runtime status. A loaded model fits while free GPU memory stays
  above the 1 GB live headroom, or above what was free right after it loaded
  when Hermes left less. A model that is not loaded fits if this app saw it
  take less than the free memory when it loaded or unloaded on its own.
  With no such reading, it counts as fitting until a switch to it has had
  one try. Ollama models count as fitting. A local entry's `whenShort` is
  `skip` (the default; the next entry is tried) or `slow` (it stays and runs
  slower).   A config with `dynamic` floors (first-token wait, granted context
  window, reply speed) first ranks that computer's installed curated models
  (`CURATED_MODEL_FAMILIES` order). It keeps the best one that fits and meets
  the floors, else the best that fits. Then it shrinks further. The granted
  window comes from Hermes' `placement`, speeds from finished replies. The first-token time of the first
  reply after 10 idle minutes is not counted, because it may include loading the model.
  `project_model_config` in `replica_store.rs` accepts those optional
  `dynamic` floors and local `whenShort` values on `model_config_put`.
  Switching down when memory runs out is immediate. Switching up needs the
  target's footprint plus 1.5 GB free beyond the headroom, and three minutes
  on the current pick. An idle check re-picks every minute (`ui.tsx`).
  Footprints, reply speeds and the current pick live in memory only
  (`routeState.ts`). Simulated-host recovery tests
  (`packages/core/tests/dynamic-llm-recovery.e2e.test.ts`) use the curated
  baseline repertoire in `baselineDesktopModels.ts` and stall/compaction-churn
  signals in `recoverySignals.ts` so a host never loops on compaction or a
  model that keeps missing the floors.
- Entries are `profile_template_put` (last writer wins), `profile_template_removed`
  (a tombstone), and migration imports, the lowest class, so any put or
  tombstone overrides an import.
- Startup never writes a `profile_template_put`. It only imports built-in
  templates that the replica does not know yet (`defaultProfileTemplates.ts`).
  A starting template's empty fields stay empty in the replica. The starting
  text goes only to the Hermes profile.
- A profile with no saved instructions runs the app's character for each
  computer's Avatar mode (`avatarCharacter.ts`), so an unsaved Avatar character
  follows that computer's mode.
- A desktop creates the Hermes profiles for templates assigned to it, in
  `apps/desktop/src/settings/materializeProfileTemplates.ts`. It changes or
  removes only profiles it created or migrated, and never overwrites a Hermes
  profile that already exists under that ID.
- Profile writes take turns (`profileWriteQueue.ts`), and the native owner queues
  them behind setup (`management_waits_for_setup`). A write Hermes refuses while
  it is working is not resent on a timer. The next profile change, finished
  conversation run or Hermes start applies it.

### Profile lifecycle

A profile ID is never reused. A renamed or removed built-in profile is
**retired**, listed with its successor and the conversation-store schema
version that purged it. The list exists three times and a contract test
(`packages/core/tests/profile-lifecycle.test.ts`) keeps the copies equal:
`profile_lifecycle.rs` (conversation store), `profileLifecycle.ts` (app) and
`RETIRED_PROFILES` in `hermes_companion.py` (Hermes). `assistant-teto` was
retired at schema 22 in favour of `assistant-companion`.

- On every open the store deletes the retired profile's threads, task threads,
  projections, outbox turns, executor runs, harness bindings, lineage and
  template. Retired streams are never advertised, served, fetched or stored.
  This device's own purged entries delivered back by a peer are dropped, and
  their authoring marks are not read as a restored backup: every comparison
  of authored heads with the keychain marks (`behind_authored_marks` in
  `replica_store.rs`) skips retired streams. Nothing can author
  into a retired thread, and a template a peer writes for a retired ID is
  never projected.
- A database at 21 or later is promoted in place, with no table reset. A binary
  older than the retiring schema refuses the database ("downgrade is refused"),
  so an old build cannot revive the profile on this computer.
- Hermes refuses to create, read or edit a retired ID and leaves it out of the
  profile list.
- `COMPANION_SESSION_EPOCH` in `hermes_companion.py` retires Avatar's Hermes
  session. When a profile's marker (`assistant-session-epoch.json`) is behind,
  the next fenced setup archives the canonical Bot Chat through Hermes'
  `set_archived` and lists its lineage IDs in the marker. The desktop backend
  never loads a listed session: it starts a fresh Bot Chat. Hermes keeps the
  archived history.

To retire or rename a profile:

1. Add it to all three lists with its successor and the next schema version.
2. Raise `CURRENT_SCHEMA_VERSION` to that version and promote the previous
   version in place in `create_schema` (`lib.rs`).
3. If Avatar's own session carried the old profile's history, raise
   `COMPANION_SESSION_EPOCH`.
4. On each machine, rename the Hermes profile with `hermes profile rename`
   before the new build first starts.
5. Update every device. Older peers keep their copy until they update, but
   updated devices never take it back.

## Hermes

- Enrolled controllers read and manage host runtimes with `device.runtimes.*`
  over `assistant.harness.v1`. Model setup returns when the host starts the
  operation. The Local Runtimes panel uses the same controls for this computer
  and remote computers. The host sends `device.download.progress` and
  `device.runtimes.changed` to connected enrolled peers, and a live read includes
  the current download. Offline controllers render the last signed
  `device_runtime_state` with editing disabled.

- **Voice errors.** Desktop and mobile show dictation and voice-call failures
  in a dismissible composer alert that expires after five seconds. Desktop
  also surfaces Hermes wake capture failures there.

- Assistant pins Hermes **1.0.0** (`HERMES_NATIVE_QUALIFIED_VERSION` in
  `apps/desktop/src-tauri/src/hermes_backend.rs`). Moving the pin requires the
  contract suite to pass (`pnpm test:hermes-contracts`).
- **Config schema.** Setup hands each profile behind the release's schema to
  Hermes' `migrate_config`, writing
  `runtime/assistant-config-migration-pending.json` first. If a migration
  stops, the next setup pass hands that profile back to Hermes once and clears
  the receipt when Hermes confirms the current schema; there is no retry timer.
  A config from a newer Hermes, or older than its migration floor, is left
  untouched, and setup fails with the profile and both schema numbers. The
  desktop shows the companion's `SetupPolicyError` text; everything else
  stays in `runtime/setup-policy.log`.
- **Managed setup bake-in.** `assistant_setup::launch` only runs when
  `option_env!("VITE_ASSISTANT_MANAGED_SETUP_VERSION") == Some("1")`.
  `apps/desktop/src-tauri/build.rs` emits that rustc-env by default and
  **panics on release** if the env is explicitly `0`. Exporting the variable
  in the shell alone is not enough: without the bake-in (and
  `cargo:rerun-if-env-changed`), an incremental `tauri build` can keep a
  binary whose launch path silently skips profile refresh. That shows up as
  Hermes setup paused and conversations that cannot load after a desktop
  reinstall. Operator rules are in [AGENTS.md](AGENTS.md) under Desktop
  rebuild / install — mandatory.
- **App updates.** Settings → Updates uses the signed Tauri updater
  (`app_maintenance.rs`). A missed release channel never fails the checker:
  the running app stays active and the UI stays idle with a soft message.
  After an Avatar update (and on the regular check),
  `ensureBundledRuntimeUpdates` refreshes **Avatar-managed** Hermes, the
  managed llama.cpp engine when it is below the qualified build, and managed
  Ollama. Externally owned Hermes/Ollama/llama.cpp/Strata installs are never
  auto-updated; Avatar only toasts when a specific known-incompatible version
  is detected (`runtimeCompatibility.ts`).
- **Renamed data directories.** Avatar's product id is
  `app.openrtc.avatar.desktop`. Hermes Bot Chat policies stamp that absolute
  profile home into `config_secret_ref`. After a rename from
  `app.openrtc.assistant.desktop`, `hermes_session_home_rebind.rs` rewrites those
  frozen homes on runtime prepare so turns are not stuck on
  `launch_credentials_unavailable[home]`. The llama.cpp router may also rebind
  its loopback port; `hermes_local_runtime.sync_llamacpp_loopback_ports` keeps
  profile `model.base_url` values on the live port through the model adapter’s scoped Hermes configuration merge. Other providers and non-model endpoints are preserved.
- Assistant reaches Hermes only through public edges: ACP over stdio
  (`hermes acp`); the Gateway JSON-RPC socket on `hermes serve` (`/api/ws`);
  dashboard REST routes; the API server; the `hermes` CLI; the files Hermes
  documents (`config.yaml`, `.env`, `SOUL.md`, `profiles/<name>/`); and plugins.
  `hermes_cli/data/plugin_api.json` in the pinned release lists the importable
  names. Importing anything else is a private hook, even when it works.
- **Private coupling.** Every private Hermes name the adapter still uses, each
  import and each attribute read or replaced on a private module, is listed in
  `apps/desktop/src-tauri/src/hermes_private_contract.json`;
  `hermes-private-imports.test.py` keeps the list exact. Before the desktop
  activates a release, its capability preflight runs
  `hermes_contract_check.py` against it and refuses the release with the
  name of each moved name and the files that use it. At run time each Python
  adapter checks only that the running release is the pinned one
  (`HERMES_RELEASE`, equal to `HERMES_NATIVE_QUALIFIED_VERSION`); no adapter
  pins Hermes files by hash.
- **Stored replies.** An ACP stream is live text, not the reply. Hermes may
  stream a retried or superseded attempt and its ACP client appends a settled
  final it did not recognise, so a stream can read A, B, B for a final of B.
  When a profile prompt finishes, the host stores the newest assistant row that
  Hermes wrote for it, read from the dashboard route
  `GET /api/sessions/{id}/messages` (`settled_profile_reply` in
  `hermes_backend.rs`), and keeps the streamed text only if that read is
  unavailable. The read uses only a management server that is already running,
  with a 3 s timeout: it never starts or refreshes one and takes neither the
  setup owner nor the startup gate.
- **Process ownership.** The desktop app owns every Hermes (`hermes serve`,
  `hermes acp`, foreground `hermes --profile default gateway run --quiet`) and
  Fabric child process it starts, via a Windows Job Object or a Unix process-group
  guardian (`apps/desktop/src-tauri/src/hidden_process.rs`), so they end with
  the app on quit, force quit, or crash. macOS does not install or keep alive a
  `<bundle>.hermes-host` or Hermes gateway LaunchAgent; startup and exit remove
  any stale Avatar-owned host LaunchAgent or `com.nousresearch.hermes.runtime.*`
  job for Avatar's `HERMES_HOME`. `ollama serve` runs detached and keeps running.
- **Ollama residency.** The desktop stores “Keep the model ready” per computer,
  off by default. When enabled, Avatar loads its configured loopback Ollama
  model through `/api/generate` at startup or when the binding changes. The
  residency plugin supplies `keep_alive` through Hermes' documented
  `llm_request` middleware. Ollama keeps the selected model resident when
  enabled and expires idle runners after ten minutes otherwise. Hermes
  assembles the conversation prefix on the real turn.
- **Ollama models and context.** Routes name the downloaded tag. Ollama's `/v1`
  API ignores a per-request context, so the window is the server's
  `OLLAMA_CONTEXT_LENGTH` or the model's own `num_ctx`. An `ollama serve` that
  Avatar starts for its managed install (0.40.21 or newer) sets a 65536-token
  window, `OLLAMA_FLASH_ATTENTION=1` and `OLLAMA_KV_CACHE_TYPE=q8_0`; for another
  installation it only fills in a missing window. Selecting a model loads it
  and fails when `/api/ps` reports less than 64K. On a local endpoint the load
  first rewrites known-broken stop strings under the model's own tag. An Ollama
  profile binding sets Hermes' `model.context_length` and `model.ollama_num_ctx`
  to 65536; every other binding removes `ollama_num_ctx`, and `llamacpp`
  bindings never carry Ollama keys (`hermes_models.py`). Avatar-prefixed model
  tags are hidden from pickers unless a profile still uses one.
- **Compaction.** When a profile is bound to a model this computer runs (Ollama,
  llama.cpp, Avatar llama.cpp, Strata, or any user-registered plug-and-play
  local engine), Avatar sets Hermes' `auxiliary.compression.reasoning_effort` to
  `none` unless the profile already sets it (`bind_model_settings` in
  `hermes_models.py`), so a thinking model does not spend minutes on each
  context compaction.
- **Compaction and memory markers.** The bundled conversation plugin registers
  Hermes' `post_compaction` hook and forwards its counts with
  `ctx.emit_to_session` as `plugin.assistant-native-conversation.compaction`.
  The gateway (`conversation_notice` in `hermes_gateway.rs`) turns that event
  and Hermes' `review.summary` session event into bounded `turn_notice`
  harness events. Both arrive for an observed turn, including after it closed.
  The host (`acceptTurnNotice` in `conversationHostService.ts`) adds each as a
  durable status part on that run's reply: "Context compacted · 182K → 41K
  tokens" or "Memory updated · …". When the reply has already settled, the host
  settles it again and the new revision wins. Hermes sends only counts, so
  Avatar shows no summary text.
- **Local engines.** Each local inference engine on a computer can publish an
  `EngineSnapshot` (`packages/core/src/harness-fleet/localEngines.ts`): its
  model families, each family's variants and each variant's status
  (`installed`, `downloading`, `paused`, `available`, `too-big`,
  `needs-engine-update`, `unsupported`; a status this build does not know reads
  as `unknown`). Snapshots ride on the on-demand `model.catalog` response as
  `engines`, never in presence. `connections[].models[].ready` stays the source
  for pickers and routing. Readers refresh a snapshot on lifecycle events, not
  on a timer. A variant may carry its served `contextTokens` and the model's
  largest `maxContextTokens`.
- **First-run onboarding.** On a new desktop install the main chat canvas shows
  a multi-step walkthrough (`OnboardingWalkthrough`) instead of history:
  Hermes/runtime install, one recommended local setup or an online service,
  profile/config/VRAM defaults, optional sign-in, and voice. The copy avoids
  jargon; models, engines and windows are under Technical details. The account step embeds
  the same sign-in form as Settings when Firebase is configured for the build.
  Local-only builds show that sign-in is unavailable. Completion is stored in
  `assistant.desktop.onboarding.v1` (local prefs only). Settings → Computer
  can run the setup guide again. Native setup still owns install; Hermes owns profiles and
  providers; the floating `NativeSetupNotice` hides while the walkthrough is
  active. Empty chat after onboarding uses `WelcomeConversation`.
- **Shared controller shell.** Desktop and mobile/web share settings IA and chat
  empty-state through `packages/ui` (`avatarSettingsCatalog`,
  `useReplicatedTranscript`) and `packages/beautiful-ui`
  (`AssistantChatStage`, `WelcomeConversation`). Host-only sections (Computer &
  runtimes, AI providers, Character, Permissions, Communications, Developer API) are catalog-filtered out on controllers.
  Mobile remains OpenRTC `deviceRole: "client"` — no Hermes gateway or local LLM
  host. Optional on-device tiny models stay under Models on the phone.
  `ControllerSurface` in `@assistant/core/browser` is the narrow port for
  enrollment/chat readiness; mesh host and client implementations stay separate.
- **Desktop settings.** One settings shell (`DesktopSettingsPage`) assembled from
  the shared catalog: Appearance, Voice (device selector when multiple desktops;
  speech engine lives here), AI providers (engines and online services),
  Models (profiles and model configs), Computer & runtimes (device
  selector, VRAM, installations, optional OpenCode and enrolled inference
  hosting), Character (optional extras and VRM), Permissions (approval mode and
  the project folder; an approval card links here), Communications (Discord), Devices, Accounts, Developer API, and Updates.
  Devices and Accounts are settings sections, not separate top-level chrome.
  Mobile/web `ClientSettings` uses the same section ids with controller content
  (client voice, remote host updates).
- **Controller cold start.** A signed-in phone or web controller never shows
  the sign-in card or a loading screen. `FirebaseAssistantAuthController`
  remembers the signed-in account in `assistant.auth.account.v1:<projectId>`
  and starts `ready` from it. Its OpenRTC session waits for Firebase to restore
  the same user before it mints an assertion. A restore with no user forgets the
  account and signs out. `AccountGate` remounts its children when one principal
  replaces another. `MobileApp` paints the last main-thread transcript from
  `assistant.mobile.transcript.v1:<accountId>` (`transcriptCache.ts`, newest
  40 turns) before the replica opens. The live replicated transcript replaces
  it as soon as it is available. In SDK-identity mode `MobileBrowserMeshChat`
  loads the saved device identity before `devices.start`, so replicated history
  opens without waiting for OpenRTC.
- **Phone chat motion.** While the phone reconnects or syncs, one line with a
  spinner follows the last message (`connectionProgress.tsx`). It only words
  OpenRTC's own mesh status and roster, so it stops when the computer is off or
  OpenRTC parks. Messages fade in and rise on launch, when sent and when synced
  (`messageMotion.ts`), and the chat glides up to make room. Older history and
  rows scrolled back to never play again. A history above 200 messages opens on
  its newest rows, and the virtual list takes their place once its rows rest at
  the same spot. `mobile-preview.html?scenario=reconnect` (`&long`) plays it all.
- **Controller onboarding.** Phone/web first-run is a short checklist (enrolled
  host, voice prefs) stored in `assistant.mobile.onboarding.v1`. It never runs
  Hermes install, local model auto-setup, Character, or Developer API — those stay
  on the desktop host walkthrough.
- **iOS calling keys.** xcodegen writes the app's Info.plist from the generated
  `project.yml`, so both iOS prepare scripts apply `patchIosCallInfo`
  (`scripts/ios-generated-project.mjs`): the microphone purpose string and the
  `voip` and `audio` background modes. The signed start authorizes one
  `assistant_voice_v1` stream on the enrolled OpenRTC devices connection.
  Native Rust moves ordered microphone frames and 24 kHz reply audio between
  the stream and Swift. By default the call is background audio, so the side
  button only locks the phone; Swift then owns the audio session, and a phone
  call holds the call until it ends or, if iOS suspends Avatar, disconnects it.
  Turning off **Keep calls going when I lock my iPhone** makes the next call a
  CallKit call with the system call screen, where the side button hangs up and
  CallKit controls activation, hold and mute.
  Opening the microphone can take a second, so one serial queue in
  `AssistantCall.swift` configures the session and starts and stops the engine;
  call state stays on the main thread, which never waits for it.
  A background-audio call shows a Live Activity (`apps/mobile/ios/call-activity`,
  iOS 17 or later) on the lock screen and in the Dynamic Island, with audio
  output, mute and hang-up buttons. Its button intents run in the app and reach
  `AssistantCall.swift` through NotificationCenter. `patchIosCallActivity` adds
  its widget extension to the generated project. The desktop speaks complete phrases from this call's reply
  text as they arrive, forwarding Pocket's audio while it is generated and
  preparing one phrase ahead of playback. Microphone frames that wait for
  Hermes are merged. When the caller talks over a reply, Hermes' floor decision
  lowers, pauses or clears it on the phone. Hermes keeps
  the measured 900 ms default pause for call turns unless configured otherwise.
  Browser calls end on hide. An iPhone call survives screen lock and app
  switches. A held call expires after ten minutes. The iOS
  Simulator has no in-call UI host, so calls with the system call screen end there.
  The production archive and device debug build both install the Tao scene
  manifest and main.mm workaround before XcodeGen for iOS 27.
- **AI providers.** Settings → AI providers opens with one statement of what
  answers chats (`ProviderStatement`), read from the Default config and the
  engine's state; setup is offered there. Below it are two shelves of tiles:
  engines on the selected computer (`settings/LocalEngineCards.tsx`), then
  online services (`settings/OnlineProviders.tsx`). A tile shows only a mark and
  a name, and lights up when the provider is ready; its description and state
  appear on hover or focus and are in its accessible name. A tile opens the
  provider's page (`settings/ProviderPages.tsx`); the two are one mounted
  component, so downloads keep reporting while the shelf shows. A page starts
  with what a non-technical user needs. Everything else is under **Advanced**.
- **Online services.** A service's page takes an API key or a sign-in, checks
  that a model answers (`validate`), and sets **Use in chats** on the Default
  config (`setOnlineModelUse`): first, only when this computer can't, or not at
  all. Connecting alone changes nothing unless Default is empty or first-run
  setup asked for it. "First" also turns off the config's dynamic mode, which
  would rank this computer's models ahead. `resolveModelRoute` never gives a
  background profile an online model from Default; a profile that could run only
  on one has its job paused. Keys are sealed to every signed-in device
  (`sharedCloudProviders.ts`). Gemini and Cloudflare are named endpoints
  (`ONLINE_ENDPOINT_CONNECTIONS` in `hermes_models.py`) because Hermes has no
  built-in provider for them; the rest are Hermes' own.
- **Local engine pages.** The basic page lists the recommended and installed
  models with one action each (Download, Load, Remove, Pause, Resume or Retry)
  and Install or Update in the header. Advanced has version, endpoint health,
  launch settings and every model grouped by publisher (from the Hugging Face
  organization, else the engine's own library) with a context-range badge and a
  variant selector with size and memory. The Ollama card is built from the device's
  runtime snapshot plus `/api/show` details on this computer; Download runs
  the device's model setup and its progress events, Remove its model removal.
  The llama.cpp card uses `LlamacppEngineAdapter` over the device's
  `manageModels`; Hermes has no progress events, so a card reads a running
  job every 1.5 s until it stops. Choosing a model for a profile stays in
  Profiles.
- **Curated model families.** `localModelFamilies.ts` in
  `packages/core/src/harness-fleet` lists the families Avatar offers (Qwen4
  35B-A3B, Qwen3.8 27B, Qwen3.6 35B-A3B, Ternary Bonsai 2.5 27B, Inkling 2
  Mini, Gemma 4 12B and E4B, Nemotron 3.5 Bolt 74B and E4B, Qwen3.5 4B and
  the 0.8B starter) and maps each to its build per engine: an Ollama tag, a
  Hermes llama.cpp catalog row, or Hugging Face GGUF files that
  `LlamacppEngineAdapter.download` fetches through Hermes' browsed download.
  `curateEngineSnapshot` puts these families first in each engine card and
  keeps every other model the engine reports. A curated build the engine is
  too old for shows `needs-engine-update` with the build it needs; a
  PrismML-only file shows `unsupported`. The offered window stops at Hermes'
  144K ladder target, or 256K for families with cheap KV (Qwen4, Qwen3.6,
  Nemotron 74B). `recommendLocalModel` / `planQwenAutoSetup` pick Qwen only
  from the device's memory as Hermes reports it: 8–16 GB unified or 12 GB
  GPU → Qwen3.5 4B Q4_K_M; 16 GB GPU → Qwen3.8 27B UD-Q4_K_M with a 4B
  backup; 24 GB GPU or 32–36 GB unified → Qwen4 UD-IQ4_XS with Qwen3.8 and
  4B backups; 48 GB and up → Qwen4 UD-Q4_K_XL at 256K with the same backups.
  Automatic setup on this computer in the desktop app serves the primary with
  **Strata** on a Windows or Linux PC with an NVIDIA GPU: Qwen4 GSQ-RCO
  IQ3_XXS from 20 GB, Q4_K_S from 30 GB, both at 256K with four slots. Avatar
  llama.cpp serves the backups, every step on other hardware, and the whole
  plan when Strata cannot start (`startStrataPrimary`). Other computers keep
  Hermes built-in / Ollama. The card of the engine that runs the primary shows
  a **Default** badge. The Avatar llama.cpp card has editable launch settings per hardware tier (context, KV, draft), persisted
  until the person resets them; Load and automatic setup apply
  `avatarServeFromDefault` over the curated serve request.
  Every default uses q8_0 KV and flash attention at 128K unless noted, and
  Qwen4 keeps its engram on the CPU with a two-token MTP draft (Auto). Local
  engines expose **Set it up for me** to download that ladder and enable Dynamic
  routing; non-Qwen families stay manual or via Avatar chat self-modification.
- **Strata, run by Avatar** (`strata_engine.rs`). Avatar downloads a pinned
  official Strata Control package, runs Strata's own installer for a catalog
  build and serves it with Strata's public CLI as an owned child. Everything
  stays under `<app data>/strata`, apart from any Strata the user has. The
  installer sizes its defaults by the GPU memory free when it runs, so Avatar
  passes the window, slots and MTP draft, and sets the memory reserve, served
  name and sampling in the run config at launch. It also asks for Strata's
  conversation cache (4 GB of RAM), which Strata otherwise turns off when RAM is
  short at start, making several clients reread their history. **Memory to leave
  free** (`limits.json`, off by default) sets Strata's `STRATA_RAM_KEEP_GIB`, plus
  those 4 GB: Strata copies the model's experts into RAM only when that much stays
  free, and otherwise reads them from the file. Strata checks once, as it loads,
  so changing the setting restarts it between requests. **Most chats at once**, in
  the same file, lowers the slots, each of which locks its context in RAM. A new GPU
  memory cap restarts Strata and Avatar llama.cpp the same way, and a model that could
  not load is tried again when a limit changes. `avatar limits` sets all three. While “Keep the
  model ready” is off, the run config has Strata unload the model after 30 minutes
  without a request (`idle_unload_s`). Its server stays up and lists the model, and
  the next request loads it again; changing the setting restarts Strata between
  requests. Model files Avatar llama.cpp
  already has are hard-linked and Strata checks their hashes. When a new
  Avatar pins another Control, the next load runs the installer again for that
  model: it keeps the downloaded files, fetches the matching engine and rewrites
  the run config. Avatar llama.cpp also installs a newly pinned build on its next load. Strata also keeps
  a converted copy of the weights, so Qwen4 takes about 56–67 GB of disk. A build
  serves under the id Avatar llama.cpp gives the same files, so profiles and
  enrolled computers keep their selection. Strata and Avatar llama.cpp never
  hold the GPU together: serving on one stops the other, a model that cannot
  load in Strata gives the GPU back, and only the last one served resumes at
  launch. Prepared builds are in the device view, so Model configs can select
  them, and a route to one loads it (`prepareLocalRoute`).
- **Strata, run by the user.** Avatar never changes it. The `strata_status` models operation
  (`hermes_models.py`) reads `GET /health` (and `/status` for engine version and
  concurrency slots) on `127.0.0.1:8080`, a saved address, or an explicit URL.
  A reply with `service: "strata"` and no API key is registered as Hermes'
  `strata` custom endpoint across **all existing profiles** through Hermes'
  `POST /api/providers/custom-endpoints` with its served `context_length` and
  `supports_vision`, never as a default model. A stopped server keeps its entry.
  The Strata card lists Qwen4 35B-A3B, Meta Muse-Glimmer 1.5 30B,
  DeepSeek-V4.1-Flash, Mistral 5 NemoChonk Nano, Qwen3.8-Flash-Next,
  Ling-3.2-Air and Inkling 2 Mini (`strataEngineSnapshot`). On Strata v0.2.40+,
  **Qwen4 35B-A3B** is qualified for multi-profile concurrent Hermes serving
  (256K context, 4+ slots, ~245 tok/s single / ~146 tok/s 4-profile concurrent
  on RTX 4090); **Meta Muse-Glimmer 1.5 30B** passes Hermes 1.0.0 and hits
  99.9% multi-turn KV reuse (262–358 tok/s) at `--parallel 1` (multi-slot
  `--parallel > 1` lacks persistent per-slot KV caching in `strata-glimmer`
  0.1.91, and concurrent requests fail until a release has the `BYIELD` fix in
  Niko1221/Strata#10917, so automatic setup does not pick it); other Strata
  models remain experimental (`docs/local-models.md`).
- **Plug-and-play local engines (BYOE).** Users can connect any local or LAN
  OpenAI-compatible engine (`qwengine`, LM Studio, vLLM, SGLang, external
  Ollama, custom `llama.cpp`/`ik_llama.cpp`, MLX-LM, API-key-protected Strata,
  or any custom `/v1` server) from Settings → AI providers → **Add your
  own** (`CustomLocalEngines` in `LocalEngineCards.tsx`).
  `local_engine_probe` inspects `/health`, `/v1/models`, `/props`, and
  `/api/tags` to discover models, context length, and vision support.
  `local_engine_register` persists nonsecret metadata in
  `runtime/assistant-local-engines.json` (mode 0600), stores any optional API
  key exclusively in Hermes `.env`, and upserts the custom endpoint across all
  Hermes profiles with `context_length` and `supports_vision` so it appears as
  a first-class local connection in Model configs and Profiles and is never
  pruned by `useSharedCloudProviders`. `local_engine_test` runs Hermes' native
  streaming + tool-calling probe (`probe_model_inference`) against any model on
  the engine, and `local_engine_remove` removes unused engines cleanly.
- **Hermes built-in.** Hermes owns its llama.cpp runtime (card title **Hermes
  built-in**, connection name the same): engine install, the catalog and its
  fit math (recommended quant, start window, native context), downloads, and
  the router-mode `llama-server` with the per-model presets it generates.
  Avatar drives it only through Hermes' public `/api/local-models/*` routes
  (`hermes_local_runtime.py`): the dashboard plugin calls its own dashboard
  over loopback with the dashboard session token. `LlamacppEngineAdapter`
  (`packages/adapters/src/hermes/llamacppEngine.ts`) maps that onto
  `EngineAdapter`: download (catalog family, exact variant, or browsed Hugging
  Face GGUF files), pause/resume, remove, load (`/activate` for a profile) and
  unload (`/eject`). The served endpoint is Hermes' built-in `llamacpp`
  provider. Hermes 1.0.0 publishes no route to override its presets. Avatar
  still sends Unsloth-aligned `LoadOptions` from `recommendLocalModel`
  (`loadOptionsFromRecommendation`): context Hermes already grants is
  `appliedLoadOptions`, and every other key returns `blockedLoadOptions` with
  an explicit reason. Hermes' presets already apply the Unsloth policy
  themselves: MTP draft, q8_0 KV cache, flash attention, Qwen4's Engram table
  read lazily from disk, and a window fit to free memory. Status and load
  report Hermes' measured `placement` per resident model (granted window,
  whether weights spilled to RAM), and the card shows it. Context checks
  prefer llama-server `/props` and fall back to the router's advertised
  `/v1/models` `context_length` when `/props` is empty or blocked by a
  one-slot model swap. A failed job shows Hermes' error and a Retry button;
  Avatar never retries on its own.
- **Avatar llama.cpp.** Avatar owns a second llama.cpp engine
  (`fast_llama.rs`, engine and connection id `avatar-llama`) — the default
  local engine on this computer in the desktop app — because Hermes'
  launch policy moves every MoE expert to the CPU on any spill and prices
  models outside its catalog generically, which held Qwen4 at about 40 tok/s.
  It installs a pinned official llama.cpp release (b13695, SHA-256 checked;
  CUDA 13 or 12 from the `nvidia-smi` driver banner, else Vulkan, Metal on
  Apple silicon) into the app data folder, downloads curated Hugging Face
  files under the names the curated variant gives (`AvatarLlamaServe` in
  `localModelFamilies.ts`; the shared Qwen4 n-gram table is saved as a
  build's second split, a vision projector as `mmproj-<model>.gguf` so it
  is removed with its model), and runs one
  loopback `llama-server` with flash attention and `--fit on`, plus
  the variant's vision projector (kept on the CPU, where it costs an image a
  second or two instead of GPU memory fit would give to experts or the
  window) and recommended sampling (Qwen4 at temperature 0.6). Two slots share
  one KV pool (`-np 2 --kv-unified`), so a teammate or Hermes' background
  memory review runs beside the conversation and each keeps its prompt cache.
  Idle slots are not copied to the RAM cache, which stalled streams. Hermes
  sends no `max_tokens`, so the server caps each reply at 32,768 tokens
  (`--n-predict`). The fit margin is
  the computer's GPU cap and never under 1536 MiB, since a smaller margin
  spills into Windows shared memory. A mixture-of-experts model gets its
  window and q8_0 KV, and fit moves experts to the CPU as memory requires;
  a launch that runs out of memory retries at half the window, down to 64K.
  A dense model (`fitWindow`) leaves the window to fit, which picks the
  largest one that stays on the GPU (at least 64K) instead of moving layers
  to the CPU. It uses q8_0 KV, or q4_0 when q8_0 leaves less than the
  variant's target window; the engine reads the served window back from the
  server. It serves one model at a time; a route to another installed
  Avatar llama.cpp model loads it before the profile binds
  (`prepareAvatarLlamaRoute`). Route sync serves the catalog request every
  time: the same request keeps the running server, and a changed one (new
  sampling or flags after an update) relaunches it. Each launch registers with Hermes through the
  `avatar_llama_register` models operation, which calls Hermes'
  custom-endpoint upsert (`upsert_custom_endpoint` with `context_length` set
  to the served window) for every scoped profile, so Hermes budgets and
  compacts against what the server holds. It also sets the model's
  `supports_vision` under `providers.avatar-llama.models` (through Hermes'
  merging `save_config`) to whether a projector is served, so Hermes sends
  images to the model itself instead of its vision fallback. A profile bound to it drops its
  profile-wide `model.context_length` so that window governs, and follows
  the server's port when it re-registers. A governor samples GPU memory
  every 5 s and acts only while the server is idle. It records the free
  memory a launch settles at. Pressure is under 400 MiB free, or under 1 GiB
  and 512 MiB below the settled level: Windows lets other programs spill into
  shared memory, so free memory stops falling near 800 MiB. After two
  samples under pressure it relaunches: fit moves experts to the CPU first,
  then the window ladder. With 2 GiB more free than the settled level for
  3 minutes, it relaunches larger. While “Keep the model ready” is off the server
  unloads its model after 30 idle minutes (`--sleep-idle-seconds`) and loads it for the
  next request; the governor leaves a sleeping server alone, and relaunches it when
  the setting changes. If the server exits it restarts it, giving up after three exits
  in ten minutes. The last request is kept in `serve.json` and served again
  when the app starts. `avatar llama status|install|download|serve|stop|remove`
  and the `assistant_desktop_fast_llama` command drive it; every change needs
  approval in the control endpoint. Removing the served model stops the
  server first. On this computer in the desktop app, the Avatar llama.cpp
  card (`avatarLlamaEngineSnapshot`) lists every curated family with an
  `avatar-llama` build to download, load or remove, plus downloaded models
  the catalog no longer lists. Each family's build is tuned on a 24 GB GPU:
  MoE models (Qwen4, Qwen3.6, Inkling, Nemotron 74B) keep their window and
  let fit place experts, and dense models (Qwen3.8 27B, Ternary Bonsai,
  Gemma 4, Nemotron E4B, Qwen3.5 4B) use `fitWindow`.
- **llama.cpp engine build.** Hermes reads its llama.cpp build from its PM
  lockfile, independent of the Hermes release. Assistant's qualified minimum
  is b12969 (`QUALIFIED_ENGINE` in `hermes_local_runtime.py`). Install and
  the card's Update (also `avatar engines update` /
  `avatar hermes engine update`) re-pin with Hermes' CLI
  (`hermes pm lock --bump llamacpp-<backend> <N>` on the dashboard's own
  interpreter) and then call `/api/local-models/runtime/install`, which
  installs the pinned build and restarts the server on it. A Hermes (re)install
  restores the pin its release shipped, so the first local-runtime request in
  each dashboard process re-pins b12969 when the pin is older, and installs it
  when an engine is installed and no model is loaded; otherwise the card shows
  Update.
- **GPU memory caps.** Each computer stores a cap on the GPU (or unified)
  memory local models may use in `vram-budget.json` (25–95%, default 75%;
  `vram_budget.rs`). It reaches peers as the runtime snapshot's optional
  `maxVramPercent`, and Avatar's fit checks (`dualLocalFit.ts`) use it.
  Hermes sizes llama.cpp models with its own fit math. Avatar-managed `ollama serve` starts with
  `OLLAMA_GPU_OVERHEAD` set to the reserved bytes. For an Ollama Avatar did not
  start with the current cap, each local Ollama route enforces the cap through
  the model: the route uses the smaller of the profile's optional `maxVramGb`
  and the computer's budget, and when the model's footprint at its window (the
  larger of its `num_ctx` and 64K) is larger it uses a managed Ollama copy
  (`avatar-…-g<layers>`) with a 64K `num_ctx` and `num_gpu` set so the
  remaining layers run from system RAM
  (`vram_budget::per_model_budget_bytes`, `managed_ollama.rs`). A model without
  its own `num_ctx` is sized at the window `/api/ps` shows it loaded with, which
  an outside server may set above 64K. That window is unknown until the model
  has loaded once, so its first load can exceed the cap; a route applied while
  it is still loaded moves to the 64K copy, which stays the route. llama.cpp and
  Strata size themselves; Avatar does not hold them to the cap. Avatar
  llama.cpp keeps the cap's reserve free as its fit margin.
- **Handoffs.** A profile hands work to a teammate only with Hermes Bot Mode's
  `message_agent`, which Bot Mode adds to each bot's Bot Chat session. Avatar's
  conversation has no `delegate_task`: two handoff tools confused small models.
  Each teammate's Bot Chat appears as a read-only worker thread
  (`hermes_delegation.py` reads it; `conversationHostService.ts` projects it),
  and results return to the conversation as report cards. Setup's profile
  refresh deletes the retired `advanced-delegation` plugin from existing
  installs.
- **Teammate approvals.** A teammate's own approval request waits in that
  teammate's gateway. While its worker thread runs, the desktop asks that
  gateway every two seconds (`bot_approvals_read`, over Hermes' documented
  `hermes gateway attach --json` and WebSocket), shows the request in the worker
  thread on every device, and returns the answer (`bot_approval_answer`). It
  joins the teammate's session only while a request waits: Hermes parks a
  teammate's question for an attached viewer instead of declining it. Teammates
  asked by other teammates, and work reconnected after an app restart, are not
  watched; their requests time out.
- **Worker results belong to one conversation.** When the conversation binds a
  companion session it records Hermes' newest Bot Chat admission as
  `botHistoryAfterSeq` in the binding. `read_bot_chat_history` returns only
  admissions after it, so a session's earlier work never lands in a new
  conversation. A different session drops the watermark and records a new one.
  At startup the reattach step projects results that settled while the app was
  closed. A turn of the main conversation waits up to 15 seconds for that
  catch-up, so they appear before the reply to the next question.
- **Desktop avatar overlay.** Avatar mode (`avatar-mode.json`, default off) turns
  the native overlay on this computer. Settings → Character
  (`OverlaySettings.tsx`) turns it on and mirrors tray controls: custom VRM
  upload, placement/nudge actions, and TTS auto-response. Uploaded VRM files are
  copied to `{app_data_dir}/avatar/models/<id>.vrm`; `avatar-picker.json`
  stores the id and `vrm_enabled` (not absolute paths). The avatar webview loads
  internal bytes when custom VRM is on. Otherwise it offers a model picker. On
  Windows, click-through keeps the layered/no-activate/tool-window styles stable and
  changes only `WS_EX_TRANSPARENT`; reapplying Tauri's cursor-ignore window flags on each hit
  region change forces a frame refresh and can flash the taskbar. Clear
  `WS_EX_APPWINDOW` so the overlay never owns a taskbar button. The tracking
  borderless overlay is non-resizable and strips Tao's caption/border styles;
  DWM non-client rendering, border color and rounded corners are disabled.
  WebView2 and the native window both use a transparent background. Z-order is
  set once by Tauri `always_on_top` at window creation; movement uses
  `SWP_NOZORDER | SWP_NOOWNERZORDER`. Do not reassert `HWND_TOPMOST`, reseat
  under `Shell_TrayWnd`, or rewrite z-order in `WM_WINDOWPOSCHANGING`: those
  demote the overlay out of the topmost band or fight every other topmost app.
  On Windows the top-level window clips the WebView to the avatar monitor's
  local work area (one pixel short when auto-hide exposes the whole display).
  The WebView child retains the overscan canvas. Placement, pointer mapping
  and scene geometry use its screen origin and client size. Monitor bounds
  and DPI come from the local device at runtime. Keep click-through style stable
  (`WS_EX_TOOLWINDOW`, no `WS_EX_APPWINDOW`). Do not pass per-window WebView2
  `--disable-features` browser args on the overlay: the main window already
  created the shared environment, and a second create with different args
  fails with `HRESULT 0x8007139F`.
- **Avatar liveliness.** The overlay renderer (`renderer.ts`) layers procedural
  life over the clips, from `liveliness.mjs`:
  - irregular blinks and eye darts
  - VRM expressions blended from the canonical phase, plus touch reactions: a
    click on the head is a pat, elsewhere a poke, and repeated pokes annoy it
  - a nap after four idle minutes; it wakes on pointer movement
  - body turns toward the pointer, the travel direction or an approval card,
    which it also briefly points at
  - hair and clothing spring bones pushed by the overlay window's movement
  - a small lean toward or away from the person with attention and speech. Her
    size follows from how far off she is and from nothing else (see **Depth**)

  Standing VRMs use neutral ankle anchors and a two-bone solve per leg before
  hand and prop placement. The pelvis carries shared sway. Locomotion, airborne
  poses, special framing scenes and scripted leg motion retain their own poses.
  Watched-window investigations have a separate 60-second cooldown.

  The renderer can suspend one idle activity for up to 180 seconds of animation
  time, preserving the local clip name, sample offset and remaining duration.
  Composer input suppresses optional gestures and wandering for 1.8 seconds.
  After an interruption, a 650 ms pause precedes resumption. Stop, quiet mode,
  drag, sleep, approval, hiding the surface and conversation or model changes
  discard the activity. Requested clips and tool executions never enter this
  memory. A moving support produces a short counterbalance and losing it can
  trigger a settling motion. See the [implementation tracker](docs/avatar-living-character.md).

  `life.ts` holds one four-minute interest, a task expectation, a return
  opportunity and decaying affect, attention and restraint. These live only
  in the current renderer and reset with the character. Idle opportunities
  reuse the existing clock and no inference. The Movement menu offers a
  camera close-up, a peek from the nearest side, a top-edge hang and a
  pull. The grip solver tracks each hand separately and clamps unreachable
  targets. The frames release on interruption and respect reduced motion.

  A finished run offers a brief opportunity to react. The local body director
  (`embodiment.ts`) may stay still, lean in, or cheer. It weighs personality,
  fading mood, recent choices and activity. It keeps twelve intent names at
  most and resets on conversation or model change and hide. No extra model,
  prompt, screen capture or input automation is involved. One overlay clock
  serves desktop and chat. Its frame-time budget admits up to four optional
  decisions per second, backs off to two, then suspends optional body work
  under sustained slow frames. This budget applies within the overlay only.

  Seated motion uses the native support rectangle. A hand can brace at
  a fixed fraction along its moving edge while the legs swing and spine
  leans. Screen targets project to the hip-depth plane. The two-bone
  solver clamps reach and releases on lost support. Guidance and approval
  pointing reserve the arms ahead of incidental contact. Explicit motions,
  dragging, sleep and reduced motion suppress these gesture layers.
  Reduced motion also clears pending IK weights.
- **Present last reply & borderless screen canvas.** The desktop overlay's local
  menu offers the active conversation's latest completed assistant message while
  idle. Presentations draw directly onto a transparent, borderless screen canvas
  with no card frame or backdrop; callers can also draw inert vector marks
  (strokes, arrows, rings, highlights, labels) at arbitrary screen coordinates
  with optional layout. The stage paginates an excerpt into inert text, code and
  short arrow diagrams connected on the canvas. It never fetches assets or
  invokes speech, inference, tools or navigation. The renderer receives only a
  point, beat index, energy and display mode. It can follow already playing
  audio. Only real guidance can supply a native destination. Only the minimal
  control strip adds an input region. Highlight pointer follows the local
  cursor for ten seconds when explicitly selected from the menu. End or Escape clears the canvas.
  Conversation changes, approvals, guidance and loss of space interrupt
  playback. An invited wide explanation can move from the actor toward the
  open space while the arm follows a visual target. Prop release precedes
  pointing. Reduced motion starts paused. Quiet movement is a session
  preference. Windows also uses the shell notification state and checks Escape
  during presentations because the overlay does not take focus. Its "busy"
  state counts only while a real window fills a display: click-through layers,
  such as the pointer of Hermes' computer-use driver, also set it.
- **Window events and displays (Windows).** She notices when the window the
  person is in is moved, resized or closed. Native code compares positions and
  sizes and sends only moved, resized or lost, never her own moves. She looks
  up at most every 45 seconds. Quiet system state stops it. Next display, in the
  Position menu when there are several monitors, moves only Avatar.
- **Moving windows.** Avatar drags, carries and resizes the person's windows and
  puts them back. No menu starts it and no single action asks. **Let Avatar move
  my windows** (Settings → Character, `moveWindows` in `avatar_mode.rs`, on by
  default) allows it, and Hobbies being on allows it too. The plugin checks this
  natively (`WindowPermission`) at every start.
  - **What starts it:** the person asks in chat; a teammate or her free time runs
    `avatar motion play move-window`, `carry-window`, `resize-window` or
    `put-window-back`; or her own mood does (`createWindowPlay` in
    `windowGesture.ts`), about every 5 to 35 minutes while she is free. What she
    moves for fun she puts back within a minute or so.
  - **Which window:** native code picks the front one in plain view on her display
    with room for it. Maximized, full-screen and mostly covered windows stay. For
    fun she waits until the person has paused for 4 seconds, and leaves the window
    they are in (on macOS, the app) alone until they have been away 2 minutes.
  - **How it runs:** Windows uses Win32. macOS uses Accessibility on standard,
    writable windows with existing access. The renderer gets only panel-relative
    rectangles and movement state. She takes hold first, then native code
    moves the window for 1.25 seconds and her overlay with it in the same turn. A
    click, Escape or a change to the window stops it. The last window can be put
    back exactly for 30 minutes unless the person has moved it. In Quiet movement
    a window she was asked to move goes without her.
- **Resting on an edge.** Lying on the screen's bottom edge plays a lying clip,
  then `lying.ts` lays the body on a floor: the trunk and legs decide its
  height, using how low the model's own mesh reaches as it lies; the chest
  comes down until the elbows touch; elbows, flat hands, knees and a stretched
  leg's foot are put on it, and a hand resting on the body stays there. The
  geometry reports that floor as the support point, measured once the 0.7
  second blend into the pose has finished, and native placement puts it on the
  edge. On Windows that is the top of the taskbar, which would otherwise cover
  her, or the display's own edge under a fullscreen window. Every clip names
  its bones through `targetBones`; the mixer cannot
  blend clips that name a bone differently and leaves it in the T-pose.
- **Avatar motion scripts.** Gestures and activities are keyframed JSON
  scripts (`motionScript.mjs` format, built-ins in `motionLibrary.mjs`) played
  by `motionLayer.ts` after liveliness and before pointing and gaze. Bone
  angles are offsets added to the clip's pose, so one script works seated or
  standing. Hands reach body-relative anchors through two-bone IK, fingers take
  named shapes, and procedural props (book, notepad, laptop, mug, magnifier
  and others, `motionProps.ts`) follow the hands. The renderer picks, in
  order: a requested motion, the motion for the current activity (thinking;
  the running tool's kind from `activity.toolId`, such as reading for browse
  tools or typing for terminals; talking while speaking; reading or
  investigating while a scheduled job runs), then an occasional idle flourish.
  Hands can also hold real things: `ledge` (the edge it sits on), `cursor` (the
  person's pointer) and `target` (the control Hermes is operating). A script's
  `root` moves and turns the whole body on every axis; motions that leave the
  ground use a closer camera that keeps the seat's size and place, and the body
  slides back when its head would leave the screen. `conversationDirector.ts`
  matches a few plain words in the newest message and picks a reaction, in the
  air when personality and free space allow. A reaction to the person's message
  plays as soon as they send it, before the thinking pose.
  Scripts are poses to head for. `motionSprings.mjs` follows them with one damped
  spring per joint that carries on from motion to motion, so nothing starts, stops
  or changes direction at once and limbs trail the torso. On the ground the trunk leans and twists into what the
  hands do; in the air it bobs, sways and streams back from its own velocity.
  `armSpace.ts` treats the head and trunk as capsules. Scripted hands and
  pointing both use it: the hand travels round the shoulder by way of the front,
  the elbow turns out of the body's way at a limited speed, and the body turns
  when a target is across it. `movement-quality.test.mjs` fails on a sudden
  jump or an arm inside the body for any built-in motion or pointing direction.
  The `cheek` anchor follows the turned head, including its local finger and
  palm directions. After pointing, `wristGuard.ts` limits bend and palm speed
  and transfers axial rotation to the forearm without moving the wrist.
  The same pass covers mixer clips, partial gestures and generated scripts.
  The catalogue test measures final hand rotation and checks jaw contact
  throughout the held part of the prone pose.
  Agents list, play, save and remove motions with `avatar motion`, and the
  bundled `assistant-avatar-motion` skill teaches them to write new ones. No
  thinking clip ships; thinking is a motion script.
- **Avatar movement (Windows).** The placement engine
  (`placement/locomotion.rs`) moves the avatar on its own (automatic placement
  only). It never walks or hops: it floats along the seated edge or over to
  another visible window on one soft arc that starts and ends at rest, sinks to
  the next edge below when the seat closes or is covered, and drifts to a
  landing after a fast drag release. A standing motion
  asked for while seated makes it rise, act and return to its seat. Movement waits for the renderer
  to stand, positions the standing feet contact (`standX`/`standY` in the
  geometry), and seats it with the existing `place` rules when it ends.
  - **Goals:** a guidance point is sent as `goalX`/`goalY` and makes it float
    over beside it.
  - **Computer use:** `avatar drive` gives the engine an errand, the window and
    control Hermes operates. It dashes beside it, hovers there following the
    window, and returns to its seat afterwards.
  - **Renderer state:** scene events carry `motion` (ready, float, fall,
    thrown, stand, dash, hover, away, there). The renderer plays motion scripts for these unless the tray's
    optional Falling or Celebrating slot holds a humanoid
    FBX (Mixamo, "In Place") or VRM Animation (`.vrma`, for example VRoid's
    official motion pack).
  - **Depth:** the screen is a window onto a deep room that the other windows
    stand in too. She always has a place in it, X, Y and distance, and keeps it
    until something changes. `nearness` is one over the distance: twice as far is
    half as near and looks half as tall. The renderer's camera stands that far
    off (`closeCamera.ts`), so her body, hair and seat keep their own size. There
    is no separate size setting. The scroll wheel sets her usual distance.
  - **Places:** `space.ts` decides what she is about and where that belongs, and
    sends it as `spot` in the geometry. Native movement knows the real windows,
    finds the exact point (`placement/locomotion/away.rs`) and takes her there on
    one slow path. It reports `away` on the way and `there` for as long as she
    stays.

    | What she is about | Where |
    | --- | --- |
    | Talking | At her usual distance; she comes back if she was far off |
    | Company | On an edge, or in empty space a little further off |
    | Reading, research (`avatar background`) | A corner, further back |
    | Making something | A corner, side-on |
    | Lost in thought | Far back, drifting |
    | Playful | Behind a window, peeking out |
    | Wants to be noticed, or asked closer | Near the glass |
    | Asleep | An edge |

    Her own work is only acted out while it really runs. Without a reason to move
    she stays about 5 to 20 minutes, less when lively or bored. `feeling()` combines
    her character, the mood Personality last set as it wears off, what just
    happened, and how long nobody has minded her.
  - **Choosing a point:** a grid over the work area scores empty space, distance
    from the pointer, length of the way and spots she liked before. She keeps off
    the window in use. After three free-floating seconds she requests an open
    spot. Native placement compares the usual projected height with 80% and
    60% at different points, keeping at least 88 logical pixels when possible.
    It waits six seconds for stable crowding or clearance before adjusting.
    A maximized window changes distance in place. Gestures keep their clock
    during these adjustments.
  - **Behind windows:** nothing is masked. The overlay window is placed directly
    below that window (`Overlay::stack`), and only while she is clear of its edge,
    so Windows hides her exactly. Only windows with free room above or beside them
    qualify. An edge further back than the front window seats her a little further
    off. Near the glass she lets clicks through, and any click sends her back.
  - **Glances:** now and then she looks at the pointer or the window in use for a
    few seconds, seldom while busy. Only their positions are used, never what is
    on the screen.
  - **By name:** `avatar motion play come-close`, `go-far` and
    `hide` hold a place until released or moved. With `--seconds`, she returns
    after the visit or when addressed from far away. An argument, a triumph or "come here" in the conversation can
    bring her to the glass at most every 75 seconds.
  - **Timing:** the overlay window moves once per displayed frame (`DwmFlush`).
  - **macOS:** the Swift controller does not move the avatar on its own, and
    it ignores these geometry fields. She comes a little nearer or goes a little
    further off where she is, but has no places and does not go behind windows.
- **Acting out computer use (Windows).** Hermes owns `computer_use`, its driver
  and its approvals. The `assistant-status` plugin registers Hermes' public
  `pre_tool_call`, `post_tool_call` and `on_session_end` hooks and reports each
  step to the
  overlay with `avatar drive`: the stage (`aim`, `done`, `failed`, `end`), the
  action, the window and the control's position from the newest capture. The
  hooks queue on a thread, return nothing and never delay or change a call.
  Typed text, key names and control labels are not sent, and the command
  refuses unknown fields. `driveStage.ts` maps actions to poses and draws the
  brackets, scan line, rings and action tag as click-through, screen-reader
  hidden marks once she hovers beside the target; the overlay window carries
  them, so they would trail it during a dash. Only her head takes the pointer
  meanwhile, so clicks near the control pass through, and earlier chat bubbles
  fade unless the message box is open. The body waits with its hand on the control until the step
  finishes, including while an approval is open, so a tap can show slightly
  after the real click. It stays home when quiet, reduced motion, dragging,
  presenting or low movement energy apply, and goes home when the Hermes turn
  that used the computer ends or is stopped, after 45 idle seconds, or when
  picked up. The turn is usually a teammate's, so the chat's own state does not
  end it. When Avatar changes this plugin it asks a running gateway to reload
  the profile's plugins (`reload_running_gateway`), which reads them only once.
  It injects no input.
- **Background profiles.** Hobbies (the `curiosity` profile) and Personality are optional extras. Each
  template selects one desktop, an interval and a quiet period. Hermes cron
  runs a preflight script that checks Avatar activity, including projected
  runs, streaming replies, voice, approvals and local interaction. Missing
  window state skips inference. A foreground interaction requests Hermes
  cron cancellation. Connected controllers send a coalesced, timestamp-only
  interaction signal over OpenRTC to their enrolled host. Desktops notify
  their enrolled peers. The receiver checks membership and freshness. No
  draft is sent and disconnected input is never queued. The activity
  snapshot records whether Hermes accepted the last cancellation.
  If Stop cannot reach a former executor, the desktop control action
  `activity.dismissStaleTask` accepts an explicit conversationId and runId.
  It only removes a day-old offline delegation from this desktop's idle
  checks. It preserves signed history and never asserts cancellation.
  Returning executors, live streams and approvals still block idle work.
  Personality reviews final user and
  assistant messages and proposes changes. A failed or cancelled review
  leaves its messages available until a proposal commits. Avatar memory shows the owner's
  local review queue. Mood and interests can update immediately. Lasting
  suggestions require acceptance. The overlay reads bounded style values.
  Launch at login starts the desktop with its main window hidden.
- **Hobbies.** The code and her own instructions call it free time. Each free period is one Hermes cron run of the `curiosity`
  profile and one activity: explore, research, learn, play, make, test or rest.
  Avatar offers three kinds (`avatar_free_time.rs`), weighed by mood, hour and
  what she did lately, with her interests listed beside them. A kind that fills
  three of the last nine activities is left out, and a notebook entry that does
  rests too. She picks one with `avatar_free_time_choose` and ends with
  `avatar_free_time_finish`. A notebook in the mind file holds at most five open
  things, each with its next step. An interrupted activity stays open there and
  comes back first.
  The profile has the `web` and `file` toolsets, Avatar's own two and
  `avatar_motion`, with which she uses her body and the desktop as she likes, up
  to 8 times a period and without approval. Its
  `pre_tool_call` hook allows only the chosen kind's tools, 12 web calls, and
  plain text or SVG files in `workspace/free-time` of that profile. Every kind
  may read that folder; explore and research may not write to it. Everything
  else is blocked, not asked about. SVG with scripts, links or outside images
  is refused, and web calls that hold the person's name, contact details or a
  local path are not sent.
  `pre_tool_call` and `post_tool_call` also tell the body the kind of step with
  `avatar activity doing`: one word from a fixed list, accepted only while that
  run holds its claim. No text, title or file name is sent. `motionScript.mjs`
  (`OWN_WORK`, `OWN_MOMENTS`) maps words to motions.
  Settings → Character lists every activity, the notebook and the files. Erasing
  removes the entry, its files and its Hermes session (`DELETE
  /api/sessions/{id}`); a session that cannot be deleted yet is retried. Hermes
  keeps the latest cron report until the next run replaces it. Only recent
  finds marked worth sharing, at most one in four, enter ordinary chat context.
- **Avatar lip sync.** Speech sends `assistant-avatar-speech` cues to the
  avatar window. Native OmniVoice/Pocket playback emits each WAV's loudness
  envelope (`local_tts.rs`) and a stop cue. Browser playback routes through an
  analyser in `LocalTtsEngine` and emits live levels through `ui.tsx`. The
  renderer turns loudness into one VRM vowel shape per syllable, and stays put
  and leans in while speaking. The focused approval card pulses
  (`avatar-highlight`) while it points at it.
- **Avatar settings.** Avatar's conversation profile cannot run shell commands or
  load skills. It lists only the `memory`, `clarify`, `assistant_settings` and
  `assistant_status` toolsets, Bot Mode adds `message_agent`, and Hermes rejects
  a call to any tool it did not offer. Its scope hook (`assistant-companion-scope`,
  Hermes' public `pre_tool_call`) only blocks a native-migration `message_agent`
  that no native handoff owner admitted. `assistant_settings` holds one read-only
  tool, `avatar_settings_read`, from the `assistant-settings` plugin that
  `hermes_companion.py` installs and enables in `assistant-companion` through Hermes'
  public `PluginContext.register_tool`. The tool runs `avatar config read`
  and returns plain text: a short summary, then an `assistant-settings-form`
  inspect card of the profile's configured model, profiles, model configs and
  keep-ready, with no instructions or secrets (Hermes' ACP adapter flattens a
  JSON result, so the result is text). The transcript shows that card in place
  of the tool call (`settingsReadCard.ts`), so a small model only writes one or
  two sentences. It does not report live busy state. Changes go to `@builder`
  through the approval-gated `avatar` path below. The same plugin's
  `avatar_motion` tool runs `avatar motion play <name>` when the person asks it
  to act something out, on the computer that runs the turn. While she is on another
  desktop, that one plays the same built-in motion from the reply it is watching
  (`remoteMotion.ts`), and the computer running the turn plays nothing.
  She is on one desktop at a time (`characterPresence.ts`). Each desktop saves
  whether it can show her, when the person last sent a message or called from it
  and whether computer use is running on it, in `character` of its replicated
  runtime state. Every desktop derives her place from those states: computer use
  first, then the latest use, among desktops that are connected and have her
  turned on. The others hide her window without changing a preference. Desktops
  that cannot reach each other each show her. Motions asked for in one go play in turn. New motions are
  written and saved by a teammate with a shell. `avatar_history_read` and `avatar_history_remove` run `avatar history
  list|remove assistant-companion` when the person asks Avatar to delete chat
  messages; the removal waits for the owner's approval card.
- **File search on a computer.** Off until the person turns it on for a
  computer and chooses its folders in Settings, This computer.
  `crates/file-finder` owns the rules, the index and the search: names, kinds,
  dates, folders and the words inside text, PDF, Office, OpenDocument and EPUB
  files. Password stores, keys, app data and hidden folders stay out even inside a
  chosen folder, and every rule is checked again before a result is shown or
  opened. Files that exist only in the cloud are found by name and never
  downloaded. The index is `file-search/` in the app's local data; turning the
  feature off deletes it. It is built while the computer, every profile and the
  voice are idle (`avatar_activity::quiet`), and stops when any of them is needed.
  Each document and picture is opened by `avatar files read|picture`, a separate
  process with a time and memory limit.
  A request goes from the companion's `avatar_files_find` tool, in the
  `assistant-settings` plugin (Hermes' public `PluginContext.register_tool`), to
  `avatar files find`, then through Fabric (`fabric_tools.rs`) to the provider that
  the same command runs as (`avatar files provider`, `--upstream-config`), which
  asks the app. Fabric discovers, routes and records the call; Avatar has no second
  way to run a file tool. The request is read by rules, without a model.
  The conversation's model gets names, folders and dates, cleaned and quoted, and
  never the text inside a file; with an online model those names go to its
  provider. Fabric's local database keeps each request and its result, names
  included, for its own retention time.
  Pictures are described once every document has been read, one at a time and only
  while the computer is idle, and are then found by what they show
  (`file_vision.rs`). A model has to name two plain colours before it is trusted to
  see. Windows and Linux use the loaded local model or the smallest installed Ollama
  vision model; a Mac runs none and asks an enrolled host over
  `assistant.inference.v1`, marked as background work, which a host that is in use
  declines or stops; it is then asked again a minute later. Models that run in the cloud are never asked. Only a picture of
  at most 640 pixels is sent, and descriptions stay in the index of the computer that
  holds the picture. Without a vision model Avatar says so and searches pictures by
  name, date and folder.
  The app shows the files from the tool's own
  result (`filesCard.ts`), never from a reply. Previews load on screen only, and a
  program or script is shown in its folder instead of being started.
- **Changing files.** `avatar_files_change` copies, moves, renames
  or deletes files that search covers, through `avatar files change` and the Fabric
  tools `avatar.files.copy|move|rename|delete`. `Finder::plan` first names every
  exact file and destination. A move, a rename and a deletion then wait for the same
  approval card as other changes by an agent (`self_config_approval.rs`), which lists
  the full paths; the answer counts for that plan only. `file_changes.rs` asks where
  Fabric's call arrives, so a call from any other agent waits too. Those three tools
  give Fabric no destructive hint, because its own approval could not name the files.
  Just before its turn each file is checked again, and one that changed is left
  alone. No file is ever replaced: the system refuses the rename, and a copy gets a
  free name. Deleting uses the system trash and is refused on a drive without one.
- **Files on the person's other computers.** A search asks this computer and every
  other enrolled one at once, or the one the person names, and a computer that is
  offline, has file search off or does not answer is named as not searched
  (`file_devices.rs`). Questions and answers use the application channel
  `assistant_files` on Avatar's existing OpenRTC connection
  (`packages/core/src/files`). Each question is signed with the asking device's
  enrollment key, for one device and one use. The computer that has the files checks
  the signature against the key it saved at enrollment, and Rust checks again before
  every answer and every piece of a file that the device is still enrolled and file
  search is on. It then runs the file tool through its own Fabric. Its index,
  descriptions and file contents stay there; names, folders and dates go to the
  device that asked, and so to the model of that conversation.
  A file is brought by the device that wants it, when the person presses Save, with
  the published `openrtc-file-transfer` on the channel `assistant_file_bytes`. Only a
  transfer this device asked that computer for is accepted. Both ends work piece by
  piece, `crates/file-receiver` keeps an unfinished file for seven days, and pressing
  Save again goes on where it stopped. The file gets a free name only once its
  SHA-256 is right: in Downloads on a computer, in Avatar's folder in the Files app
  on an iPhone. Avatar has no retry timer for this. The fifth file tool,
  `avatar.files.send`, asks another computer to bring a file in the same way. A phone
  has no files to search and is never sent one; the person presses Save there.
  To change files on another computer, that computer plans the change and names the
  exact files, the person approves them where they are asking, and the plan runs once
  there if it still names the same files. The person can answer on the phone,
  as with every change held for them (`ConversationHostService.syncHostApprovals`).
- **Cross-profile status.** Every Hermes profile home enables the
  `assistant-status` plugin and its `assistant_status` toolset. The
  `avatar_profiles_status` tool runs `avatar profiles status`, which composes
  the desktop activity snapshot (idle, background claim, priority) with the open
  window's `profiles.status` action (per-conversation open runs, streaming and
  approvals). Contracts tell every profile to call this for whether Avatar's own
  team is working and not to invent busy state from the settings card. It knows
  no other app: the caller passes the name in the question as `named`, and a name
  that is not the team's gets no snapshot, only the instruction to ask a teammate.
- **Changed tools reach chats that exist.** Hermes sends each chat the tool
  descriptions it was started with until Hermes itself is updated. When a Bot
  Chat's pin describes one of Avatar's tools differently from this build, fenced
  setup clears the pin's version (`obsolete_chat_tools`), and Hermes takes the
  current definitions on the next turn. The chat and its history stay.
- **Things Avatar does not know.** A question about another app, tool or service
  on the computer, or a name it does not recognise, goes to a teammate: Builder
  for this computer, Researcher for the outside world. The teammate contract tells
  them to look on the computer first, read the tool's own help, change nothing,
  and end with what it is and the command that shows it. When their answer
  arrives, `_save_learned` in the `assistant-settings` plugin compares it with
  Hermes' `MEMORY.md` and adds what is missing: name, what it is, and only
  commands or places the answer really contains, never today's state or a secret.
  The model did this by itself in about half of replays, and repeated entries it
  already had. Replayed on Qwen4 35B IQ3, unknown-app questions were handed off in
  6 of 16 before and 40 of 40 after, with 30 of 30 everyday turns unchanged.
- **Handoff decisions.** Hermes decides when to hand off: Bot Mode's
  `message_agent` protocol ("ask <name>" is a handoff), its tool-use guidance
  (`tool_use_enforcement`), its stall guard, and its rejection of calls to tools
  it did not offer. Avatar adds no hint before generation and no repair turn
  after it. `intent_ack_continuation` stays at Hermes' `auto`: forced on, it
  pushed correct replies like "just say the word and I'll pass it to Builder"
  into extra turns and an unasked handoff. Avatar's Hermes options live in
  `CONVERSATION_AGENT_OPTIONS`, which the handoff harness also uses and which
  setup's profile refresh applies to existing installs. Avatar's contract tells
  it to hand work off right away, since the teammate gathers any details it
  needs; without that, Avatar quizzed the person with a clarify card first.
  A relay ends with the teammate's `Report: <path>` line, which the app shows as
  the report card. The handoff rules live only in that contract: the built-in
  Avatar character (`COMPANION_PERSONA`) holds none. A second copy there repeated
  an example acknowledgement that Qwen4 then said in 30–45% of scripted
  handoffs without calling `message_agent`; with one copy it did not happen in
  120 replays.
  `scripts/hermes-avatar-handoffs.py` qualifies the handoffs. Its
  negative cases are casual turns that must start no handoff, including declined,
  asked-about and advice-question mentions of teammates, and a notify-only FYI
  that a teammate must not answer or message back about. A sender that catches a
  wrong teammate answer and asks once more is judged on the answer it relays.
- **Teammate silence.** Hermes Bot Mode tells every profile to answer a
  teammate's "[no reply needed]" or FYI message with `[SILENT]`. Avatar's
  conversation contract says to relay anything a teammate asks it to tell the
  person, even when marked "[no reply needed]". Every other profile, including
  ones the person creates, gets a managed `assistant-teammate-contract-v1`
  block in `agent.system_prompt`: a teammate message that asks for anything
  always gets a real answer, and an exact-reply request gets exactly that text.
  Without that last rule Builder took a teammate's exact-reply check for prompt
  injection and refused it. `profile_preferences` refreshes the block on
  startup and before each turn and keeps the person's own prompt text. Without
  these rules Qwen4 went silent on such requests in 2–6 of 10 replays.
- **Approvals, computer use, and voice meter.** Permission cards offer Hermes'
  own `once`, `session`, and `always` choices (computer control stays one-use);
  timed approval grants and their private wrappers are removed. Computer use
  runs through Hermes' own tool and driver with no duplicate capture driver.
  **Continuous voice STT (Parakeet).** Hands-free and Discord voice calls
  transcribe through Hermes' continuous recorder with a host-managed Parakeet
  Unified English INT8 model and Silero VAD under `{app_data}/speech-models/` (composer
  push-to-talk keeps Moonshine in `assistant-local-speech`). Parakeet is a
  Hermes streaming transcription provider (`open_stream_session`), so words are
  read during speech and little is left to do when the turn ends.
  Silero, not loudness, decides what is speech, and quiet audio is raised for it
  first, so whispers and one-word answers count and room noise does not.
  `SpeechGate` wraps Silero with a slow room-noise floor learned in 100 ms
  blocks: a caller must rise above the floor for confirmation, the floor then
  freezes for the sentence, and short quiet gaps release it so steady television,
  babble, or fan noise does not become a turn. Long continuous speech is closed
  into bounded parts every 12 seconds so decoder input stays small.
  Calls default to 0.9 seconds of trailing silence unless Hermes has an explicit
  setting. Parakeet receives the original sample rate for resampling.
  **Partial transcripts.** While a turn is still being spoken, the Hermes
  streaming provider emits `voice.partial`; desktop and mobile call UI, and the
  chat composer's native speech engines, render the latest partial above the
  composer. `agreePartial` applies LocalAgreement-2 client-side: words shared by
  the previous and current readings are stable and full opacity, and the revised
  tail stays tentative at reduced opacity until the final transcript replaces it.
  Mobile voice calls forward the same partial over the workspace protocol as
  `voice_call_partial`. See [docs/voice-noise-suppression.md](docs/voice-noise-suppression.md)
  for the noise-gate behavior and the planned Tier 2 VoxLock pass.
  **Full-duplex calls.** Every call is client audio: the phone or the desktop
  page captures the microphone and plays the reply, so the platform's own echo
  canceller sees both. The desktop page speaks calls made there
  (`desktopCallSpeech.ts`), and `lib.rs` allows that page the microphone, so the
  system's own setting is the only prompt; a paired device's call uses that device's microphone
  and speaker. While a reply plays, `hermes_voice_duplex.py` holds the caller's
  audio with a 1.2 s lead-in, counted in samples rather than clock time. The
  `floor` in each `audio` and `playback` answer tells the speaker to `duck`
  after 0.3 s of speech, `pause` after 0.6 s, and `play` or `stop` once the held
  words are read. Listening words ("mm hmm", "okay") and the reply's own echo
  resume it, except that "yeah" answers a question it just asked. An
  interruption hands every held word to Hermes, and `voice.barge_in` cancels the
  run still writing that reply. The call goes on. The client names each clause
  it plays (`text`) and, when interrupted, returns the reply text actually
  played (`heard`).
  The managed `assistant-voice-turn` plugin in the companion profile uses
  Hermes' public `pre_llm_call` hook and `llm_execution` middleware. The voice
  process reaches it over an authenticated local pipe. It reads the conversation
  into a loopback model's prompt cache while the caller talks and drafts the
  reply from the words heard at a pause. A draft runs no tool and writes no
  history; it is used only when the real request matches it exactly, and is
  otherwise dropped. Later requests carry the latest interrupted reply only as
  far as it was heard, followed by a dash. Earlier ones are whole again, because
  a model shown many cut replies starts to stop mid-sentence. The stored chat
  keeps the full text.
  When a call opens, and when an `audio` answer says the caller is `speaking`,
  `ConversationHostService.prepareTurn` chooses the model route and opens the
  chat session. The next message uses that once, within 30 seconds, and only
  while the saved profiles, model configs and session are unchanged. Typing
  prepares the same way only when “Keep the model ready” is on.
  **Local response speech (Pocket TTS).** Once Hermes is ready the desktop warms
  the selected installed voice, falling back to the other installed engine.
  Native rendering reuses one application-owned Hermes Python helper for the
  selected runtime and voice. It calls Hermes' text_to_speech_tool for each
  chunk. Cancellation, failure or a change of runtime or engine discards it.
  Phone and browser capture send 100 ms mono PCM16 frames. Under backpressure
  pending frames coalesce into at most 500 ms per request with six seconds of
  queued input at most. A confirmed remote call start includes voice preparation. The phone requests
  audio without repeating setup on the first reply. The desktop page uses the
  same capture and limits. Calls follow Avatar's
  main thread independently of the visible pane. The phone signals playback
  after decoding, when the playback engine enters playing. Call-scoped control
  messages serialize start and end so a short clip cannot leave the host
  holding the caller's audio after a delayed acknowledgement. The provider releases
  weights after an idle hour. Long replies are split at sentence or
  soft punctuation within Pocket's tokenizer chunk budget and Hermes'
  `max_text_length` (800 characters). Desktop native playback (`local_tts.rs`)
  and client Pocket playback (`packages/core/src/speech/localTts.ts`) synthesize
  chunk *N+1* while chunk *N* plays, apply a short (~8 ms) fade at chunk
  boundaries, and `stop()` / barge-in drains the queue. The Pocket Python path
  prefers teacher-forced continuation between chunks via
  `get_state_for_audio_prompt` when available.
  A Pocket clone reference's voice state persists in the engine's `embeddings/`
  directory. The file key covers the reference's SHA-256, the model revision,
  the language and the preprocessing version. A corrupt entry is recomputed, a
  failed save still serves the request, and every other cached entry is pruned.
  A clone manifest without cloning weights fails; it never falls back to the
  packaged preset voice. The engine stays on pocket-tts 3.3.0.
  Hermes' streamed speech uses Pocket as a Hermes plugin TTS provider
  (`hermes_voice.py`, `register_tts_provider`). Its `stream()` asks the speech
  helper for framed PCM (`H` header, `P` samples, one terminal `E` or `X`) from
  the engine's streaming generator, so the first audio arrives before the
  sentence finishes. The helper stops generating when the client closes. Its
  `synthesize()` is the whole-file path. `tts.provider: pocket` selects the
  plugin with no `tts.providers.pocket` command entry; the runtime paths live in
  `assistant-pocket-tts.json` in the Hermes home, written by `hermes_tts.py
  configure`. OmniVoice remains a command provider with no streaming.
  An in-call Pocket clause at speed 1 opens Hermes' public WebSocket
  `/api/audio/speak-stream` on the management server. Loopback accepts the
  management session token; one-use socket tickets belong to the Webapp. It names
  no profile: Hermes keeps plugin voices per profile, and Pocket is registered in
  the main home. Where a selected voice is not registered, Hermes speaks with its
  online Edge default and still reports the selected name. Call start and Discord
  preparation therefore refuse until Avatar's plugin has registered the local
  voice, and the speech helper process cannot load the Edge package. PCM (int16,
  24 kHz, mono) is forwarded on `assistant_call_speech` as a start frame, sequenced
  chunks, then end. Four frames may be unacked. Stop and hang-up send
  `{"stop":true}`. A Hermes `fallback`, a rate other than 24 kHz, or any failure
  before the first PCM chunk sends one whole WAV on the existing message-speech
  transfer and does not also send PCM. Read-aloud and non-call playback stay on
  that WAV path. The phone starts playing on the first audible chunk and keeps
  the reply queue's prefetch.
  The call voice-level meter runs as the bundled `assistant-voice-meter` plugin
  (`apps/desktop/src-tauri/resources/hermes-plugins/assistant-voice-meter/`),
  reading the running recorder's public `is_recording` and `current_rms` and
  emitting `plugin.assistant-voice-meter.level` via `broadcast_plugin_event`
  (the recorder instance on `hermes_cli.voice` is its single private read, with
  no monkey-patching).
  Every in-app call control is one pill (`AssistantCallPanel` in `packages/ui`):
  a waveform of both sides, then mute, audio and hang-up. The desktop and overlay
  draw the caller from that meter and Avatar from the page's speech cues
  (`voiceLevel.ts`). An iPhone call reports both levels from `AssistantCall.swift`
  as `callLevel` while the app is on screen.

- **OpenCode (optional).** Computer & runtimes can install a managed or
  existing OpenCode CLI (a managed install gets 2.6.7) beside Hermes and Ollama.
  Builder's Hermes profile prefers `opencode-acp` when an OpenCode 2 release from
  2.2.7 on is present; otherwise it keeps Hermes ACP. Avatar does not replace Hermes' agent loop — it ships the
  binary, records the installation choice, and syncs Builder's ACP toolset.
  T3 Code's Avatar · OpenCode launcher rejects remembered cross-OS binaries
  (for example a Windows `.exe` path on macOS), skips CLIs whose `acp`
  subcommand dies immediately, and rediscovers a working local build.
  Without an enrolled inference host, it picks the first reachable loopback
  model from Hermes' configured default and local providers (`avatar-llama`,
  Ollama, llama.cpp, Strata). An enrolled host still fails closed when the
  OpenRTC route is down.
- **Developer API and enrolled inference.** Settings → Developer still
  exposes loopback OpenAI/Anthropic-shaped routes keyed for third-party tools.
  The gateway routes shared models to local Ollama and, when Hermes reports a
  managed llama.cpp router on loopback, to that engine as well. Separately,
  **Enrolled inference hosting** advertises `assistant.inference.v1` on an opt-in
  host. Authenticated enrolled peers send `inference.request` frames on that
  channel. The host checks current pairing and Developer API model grants,
  including the live Avatar llama.cpp child and its actual port. The desktop
  client correlates replies by request and admitted device. Selecting a host
  starts an authenticated loopback adapter for OpenCode. Avatar resolves the
  selected device through its **existing Avatar OpenRTC mesh** (same
  authenticated device connection as conversation/harness). It never forwards
  the adapter credential. The v1 protocol buffers each reply, including SSE,
  in one logical frame of at most 256 KiB.
  **Never** use the separate OpenRTC Proxy product (`proxy-rs`, Proxy.app,
  `OpenRTCProxyVpn`, proxy-vpn-helper), SSH tunnels, or VPN port forwards for
  this path. Proxy is unrelated tooling; enrolled Mac→host model traffic stays
  inside Avatar.

## Ownership

| Owner | Owns | Assistant's part |
| --- | --- | --- |
| Hermes (on each computer) | Agent loop, profiles, sessions, memory, skills, cron, wake word, voice, computer use, built-in tools, model providers | Integrates through its public edges; does not rebuild any of these. Each Hermes gateway stays on the computer that owns it. |
| OpenRTC | Transport between devices, device discovery, authenticated carriage, connection lifecycle, retry and reconnection, including coordination-gateway grant minting and WebSocket handshake classification (HTTP 429 admission waits, non-retryable 402) | Names the target device and sends conversation and management commands over OpenRTC. Calls `devices.start` once per mesh host generation and remeshes only on an explicit user Retry. Same-principal auth refresh updates assertions in place and must not tear down the mesh owner. Adds no retry timers, connection state or route selection. Rate-limit Retry UI presents OpenRTC's wait; it does not schedule remesh. |
| Fabric | Extra and remote MCP tools, routing, leases, policy, audit | Connects Hermes to Fabric and offers this computer's file tools as a Fabric provider. Fabric uses its own `fabric.capability.v1` channel, and Assistant does not advertise Fabric tools in presence. |
| Assistant | Same-account device enrollment, the `assistant.conversation.v1` protocol with ACKs and idempotency, replicated history, approval UX, transcript projection, UI, and its own llama.cpp engine (Avatar llama.cpp) | This is the product layer. Avatar llama.cpp reaches Hermes only as a custom endpoint. |

The desktop host's streaming cadence is traceable with `ASSISTANT_DISPATCH_TRACE=1`: `stream.publish` (host sends a `stream_delta` to subscribed devices), `stream.receive` (a peer's delta arrives) and `stream.render` (the delta is applied to the conversation store the UI renders from), each as one `[assistant-dispatch]` stderr line with `conv`, `seq`, `chars` and wall-clock `at` in ms, written through `assistant_desktop_dispatch_trace`. Unset, the WebView stops calling native after the first reply. Each device has its own ordered queue of `stream_delta`s, and a turn never waits for one, nor for commit announcements: a device that is asleep only loses its own live pieces, and replication brings it the saved reply.

## Security

- Replicated history accepts entries only from enrolled devices
  (`StoreError::Unauthorized`). Revoked devices are cut off at ingest and relay.
- T3 Code switches register Hermes, OpenCode and Pi over local ACP stdio.
  This agent access is independent of HTTP grants (see [Developer API](docs/developer-api.md)).
- The optional Developer API is off by default, binds to `127.0.0.1`, and stores
  only a hash of each client key ([docs/developer-api.md](docs/developer-api.md)).
- `avatar` talks to the running desktop over an owner-only local endpoint
  ([docs/avatar-cli.md](docs/avatar-cli.md)). Hermes' runtime `PATH` includes the
  sibling directory containing `avatar` when present, and bundled managed
  skills (`assistant-rich-presentation` — covering `assistant-settings-form` and
  `assistant-approval` cards — and `assistant-self-config`, plus the Discord,
  scheduled-work and OpenCode skills) sync to `default` and every Hermes
  profile under `profiles/` on each setup pass. Each bundled skill carries a
  front-matter `version` and a lock of every released (version, sha256) in
  `hermes_backend.rs`; a test fails when the text changes without a new
  version. A copy whose hash is a released one, or whose marker matches, is
  replaced in either direction, so upgrades and downgrades both converge. A
  copy edited at an older version is backed up as
  `SKILL.md.local-<version>-<time>.bak` and replaced. Only an edit at the
  current version, or a deletion, is kept; `avatar skills reset` overrides
  those. Self-configuration commands (`config read`, `model-configs`,
  `ollama residency`, `models inspect`, `models pull`, `models test`, `config snapshot`, and
  `config apply`) write changes only through signed replica events and local
  residency settings, store logical owner-only snapshots under
  `<appData>/config-snapshots/` without ever copying SQLite files, restrict
  model pulls to Ollama library and Hugging Face GGUF references, and never
  expose cloud provider secrets. `config read --hosts` timestamps the local
  probe and reports remote inventory as last-synced snapshots. `models inspect`
  reads the public registry manifest for the requested tag and returns weight
  and full download bytes. `models pull` runs on local Ollama, checks that
  the optional `--device` matches this computer before requesting approval,
  and requires room for the full artifact plus 2 GiB on its models drive.
  An agent's `avatar` call that changes
  anything (`models pull`, `config apply`, `config snapshot restore`,
  `model-configs put|remove`, `profiles put|remove`, `ollama residency set`,
  `devices revoke|restore`, `engines update`, `skills reset`, `ui call`) holds until the owner answers the composer approval
  card, bound to that exact command, single use, 150 s expiry
  (`self_config_approval.rs`, `agent_ctl.rs`). While a reply runs, the account's
  other devices show the same request under it
  (`ConversationHostService.syncHostApprovals`); the first answer wins. With
  nothing running, or a request too long to show whole, only the desktop card asks. Windows checks the app's job
  object. macOS and Linux use the socket peer PID, owned process groups, and OS
  parent ancestry to recognize managed processes. Unix callers whose identity
  cannot be verified require approval for changes. A verified owner terminal
  outside the managed tree runs directly. `ASSISTANT_CTL_CALLER=agent` can also
  identify agents outside the managed tree. `ui state|actions|call` reach the
  open window: `ctl_ui.rs` emits the request to it and `ctlUiHost.ts` answers
  through `assistant_desktop_ctl_ui_reply`, running the window's own handlers,
  `tauriBridge` exports, replication store methods or allowed Tauri commands,
  so an agent can make any change the UI can. `meetsHermes64k` uses the model's effective
  context: the loaded window from `/api/ps`, else `num_ctx` capped at native
  `context_length`.

## Rules

- A device never restores its database under the same device ID. A restored or
  forked database is detected and recovers automatically under a new device
  identity.
- Startup code writes only profile imports, never ordinary template edits.
  Startup and materialization may import built-in templates, but an import never
  overrides a put or a tombstone.
- Assistant reaches Hermes only through public edges.
- No legacy compatibility: delete an old system rather than migrating or
  shimming it, and adopt only state that Hermes owns.

### Focused desktop chat

The overlay owns the VRM and animation clock. Focused desktop chat requests a
projection of the live scene in the model panel's own shape, up to 1440 pixels
high, on the same-origin avatar-chat-stage channel. The panel grows with the window's height
once the chat column has its full width (`chatStageLayout`). Only after
the chat paints a frame does the overlay hide its model and omit its model hit
region. Blur, leaving chat or losing the chat heartbeat restores the overlay
without writing the Avatar mode preference. Native placement stays device-local.
The renderer skips the hidden desktop draw. Only one chat frame can be outstanding before acknowledgement or timeout.
The local conversation director checks the latest user or assistant message
for short expression cues. It keeps up to twelve decisions for the active
conversation in memory. Replay reproduces those gestures with pauses capped
at four seconds. It stores neither text nor audio. Explicit motions and
reduced motion take precedence. Playback loudness drives the mouth.
