**Hosted test access.** The native-apps commands below are private operator lanes requiring test-issuer credentials. For contributor enrollment checks use [real-device testing](environment.md).

# Assistant Test Strategy

## Goal

Use the cheapest test that can disprove a change, then escalate only when the
changed ownership boundary requires stronger evidence. Real native app,
simulator, and physical-device runs are release evidence; they are not the
default edit-test loop.

## Test pyramid

| Tier | Typical time | Purpose | Commands |
| --- | ---: | --- | --- |
| 0. Audit and type contracts | Under 10 seconds | User-device avenue inputs, bilateral product frames, schema bounds, route generations, source ownership, and platform-helper compilation | `pnpm test:connection:fast` |
| 1. Deterministic product regressions | Seconds to under a minute | Signed same-account enrollment, protocol, repository, two-client convergence, speech playback/capture contracts, host service, component state, and SQLite behavior without app processes | `pnpm test:conversation:fast`; `pnpm test:speech:fast`; `pnpm test:conversation:sqlite`; targeted `vitest run <files>` |
| 2. Package and bundle contracts | Usually under a few minutes | TypeScript package graph, production frontend output, native resources, retired-QR exclusion, and published OpenRTC bridge compatibility | `pnpm check`; `pnpm build`; `pnpm test:connection:bundle-contract`; `pnpm test:workspace:openrtc-native-contracts` |
| 3. Native process E2E | Several minutes | Tauri IPC, protected OpenRTC carriage, process restart, credential-store integration, and shipping dependency graph | `pnpm test:e2e:native-apps` |
| 4. Simulator or physical smoke | Operator time | Same-account sign-in, native resume, signing, microphone permissions, and bilateral real-device proof | iOS simulator helper or the physical acceptance sequence |

Run tiers 0 and 1 repeatedly while implementing. Run the narrow applicable
tier 2 command at a milestone boundary. Run tier 3 only when a native,
transport, lifecycle, credential, or release boundary changed. Tier 4 remains
an explicit platform/release gate.

For the ordinary edit-test loop, use:

```bash
pnpm test:changed:plan
pnpm test:changed
```

The planner maps only dirty Assistant paths to their owning deterministic
lanes. It can recommend a native scenario, but it intentionally never launches
one. This keeps an accidental broad diff from consuming managed OpenRTC,
Hermes, Ollama, simulator, or app-process resources. Inspect routing for a
prospective change without editing files with
`pnpm test:changed:plan -- --paths=packages/core/src/conversation/protocol.ts`.

Successful fast lanes buffer command output and print only one timing line per
check. On failure they print bounded captured diagnostics. Set
`ASSISTANT_TEST_JOBS=1` when debugging ordering or on a resource-constrained
machine; the default is two independent checks at a time.

Desktop and mobile Vitest use at most eight workers. Set `VITEST_MAX_WORKERS` to
use fewer or more.

## Workspace checks and Hermes contracts

In a fresh checkout, no manual package build is needed:

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm test
```

`check` and `test` first run `pnpm build:packages`, which builds everything in
`packages/` in dependency order, because apps import those packages' `dist`
output. Running a single app's `tsc` directly still needs that build once.

Desktop and mobile Vitest need no `NODE_OPTIONS` on Node 25. Their Vite
configs turn off Node's built-in `localStorage` in test workers so the test
DOM's implementation is used.

`pnpm test` does not run the Hermes Python contracts. Run them separately when
changing a Hermes adapter or the pinned Hermes release:

```bash
pnpm test:hermes-contracts
```

The runner executes every `apps/desktop/tests/hermes-*.test.py` that reads
`ASSISTANT_TEST_HERMES_SOURCE`, using the Python from that source's `venv` (or
`.venv`). It uses `ASSISTANT_TEST_HERMES_SOURCE` when set, otherwise the newest
installed desktop-app release matching `HERMES_NATIVE_QUALIFIED_TAG` in
`hermes_backend.rs`. It fails when no source is found, when any test fails, and
when any test is skipped. Running one of those files directly without the
variable can skip every test and still report `OK`, so that is not evidence.

## Fast routing by change

| Changed area | First gate | Escalate when |
| --- | --- | --- |
| User-device discovery, signed enrollment, route generations, reconnect, device credentials | `pnpm test:connection:fast` | Run the bundle contract after changing exports/build wiring; use simulator only after changing native credential or resume integration |
| Phone as a client of a computer: sign-in, models and profiles, prompts and replies, approvals, offline, more than one computer | `pnpm test:phone` | Joins the shipped phone client to the shipped desktop services over the real history store; only the link and Hermes are simulated. Needs Rust 1.92+, and fails rather than skips without the store bridge. Use a simulator for native keychain, resume or layout |
| Conversation schemas, ACKs, cursors, outbox | `pnpm test:conversation:fast` | Add `test:conversation:sqlite` for persistence/transaction changes |
| Local STT/TTS engine, model manifest, or capture bridge | `pnpm test:speech:fast` | Use one native microphone/playback smoke only after Web Audio, OS audio-session, native plugin, or model-runtime changes |
| Desktop/mobile conversation UI | Exact component test file | Add the app package suite for shared state/controller changes; no native E2E for presentation-only changes |
| File search: rules, index, matching, hostile names | `cargo test --manifest-path crates/file-finder/Cargo.toml` | Run `node scripts/file-search-e2e.mjs` on Windows after changing the path from the tool through Fabric to the result card. Add `--pictures <dir>` to measure picture search with a local vision model |
| Files between devices: requests, transfer, approval elsewhere | `packages/core/tests/device-files.test.ts`, `cargo test --manifest-path crates/file-receiver/Cargo.toml` and `pnpm test:phone` | Run `node scripts/device-files-e2e.mjs` on Windows after changing how computers ask each other or bring files. It runs two isolated copies of the app; only the OpenRTC link and the device list are simulated |
| SQLite migrations, retention, recovery | `pnpm test:conversation:sqlite` | Native restart E2E only for a shipping migration or process-boundary change |
| OpenRTC protected carriage or Tauri IPC | Owning OpenRTC tests, then `test:workspace:openrtc-native-contracts` | Run only the matching native scenario after the owning contract lane is green |
| Tauri config, capabilities, bundle resources | Targeted Rust check plus the relevant native-build target | Native app E2E only if runtime behavior, not packaging alone, changed |
| Documentation or static test tooling | Static contract/test only | Do not launch apps |

## Native E2E entry criteria

Start a native scenario only if at least one condition is true:

- protected admission, connection lifecycle, reconnection, or route generation
  changed;
- Tauri IPC or credential-store behavior changed;
- a host process restart or durable native SQLite boundary must be proven;
- deterministic tests cannot reproduce a native-only failure;
- Web Audio user activation, native microphone permission, audio-session
  routing, or real pinned-model inference must be proven;
- the branch is at a release-candidate gate.

Before starting it:

1. Require all relevant deterministic tests to be green.
2. Confirm no competing desktop host process is running.
3. Use one isolated credential and database directory.
4. Record only identifiers, state transitions, cursors, and digests.
5. Stop owned processes when the bounded assertion finishes.

Do not repeat a successful native lane unless its inputs changed. Record its
outcome in the pull request and return to deterministic tests.

Speech uses a separate evidence boundary: `pnpm test:speech:fast` is the normal
edit loop and never downloads a model, opens a microphone, or plays audio. It
proves synchronous Web Audio unlocking, exact PCM buffer construction,
non-silent/finite output validation, cancellation, desktop sample flattening,
mobile storage/install routing, transcript validation, native capture bounds,
and pinned open-license model metadata. A native smoke remains necessary only
to prove OS permission presentation, audible device routing, and one real
Moonshine/Kitten inference on release hardware.

### Voice test change review

A read-aloud tap, preview, automatic reply or in-call sentence must reach the
selected output once. A failed call must release capture, fence late callbacks
and allow a fresh call. Checking a render request alone misses silent output,
a stuck playback gate, dropped second sentences and stale microphone leases.
The UI tests keep the real queue and playback engine, replacing the mesh,
worker and sound device at their existing boundaries. Call tests inject faults
at the existing capture and control interfaces. A separate installed-model
check measures real WAV output and recognition without recording a user.
The installed check uses the same persistent Hermes process and provider
as desktop rendering. Its first-chunk timing measures model output, not
speaker onset. Run it in the Hermes Python environment with NumPy and Sherpa,
on the same volume as the installed weights. Use a new output folder each time.

~~~shell
python apps/desktop/tests/capture_voice.py --engine pocket --data <app-data> --hermes-source <release> --output <new-folder> --max-seconds 3
~~~

Use `--engine omnivoice` for the other installed engine. The report records
preset versus cloned voice, preparation, synthesis, additional render time,
clip duration, clipping and recovered words. No production test switches are required. These checks cannot establish
physical speaker routing, Bluetooth behavior or microphone permissions.

On a debug iPhone, group message-speech events by messageId and streamSequence.
Subtract atMs between playback-requested, playback-confirmed, host-requested,
host-received, playback-starting and playback-completed. Compare the host
request interval with the corresponding total_ms in the voice playback.log
and generationSeconds in runtime.log. The remainder includes both transport
and application overhead. Do not subtract clocks on different machines.
Verify the physical output separately with speaker, receiver and Bluetooth,
including an interruption, backgrounding, hang-up and redial.

## Full-duplex voice replay

`scripts/voice-duplex-replay.py` qualifies turn-taking without a microphone, a
room or a clock. It plays recorded speech, listening words, noise and echo at
several levels through the shipped Silero, Parakeet, floor and Hermes listener
in sample time. It checks that every word survives an interruption, that
listening words and echo never stop the reply, and how long each step takes.
Run it after changing `hermes_voice*.py` or updating Hermes, Silero or Parakeet.
It takes about half a minute and exits nonzero when a gate fails.

~~~shell
<hermes-python> scripts/voice-duplex-replay.py --hermes-source <release> --models <app-data>/speech-models --fixtures <cache-folder>
~~~

The same input prints the same trace digest, so a changed digest is a changed
decision. Transcription time is measured apart from it. The replay cannot
establish how well a real room, speaker or Bluetooth headset cancels echo.
`hermes-voice-turn.test.py` covers early drafts and heard-only history.

## Bounded native scenarios

| Scenario | Command | Stops after proving |
| --- | --- | --- |
| Connection | `pnpm test:e2e:native-apps:connection` | Native host/client startup, same-account signed enrollment, and bilateral mesh visibility; it does not wait for or require Hermes/Ollama |
| Harness fleet | `pnpm test:e2e:native-apps:harness-fleet` | Bilateral published-OpenRTC connection, signed enrollment, remote Hermes job creation, and matching run-now convergence |

There are no native chat scenarios: conversation behaviour is covered by the
native replication and host-service tests. `test:e2e:native-apps` runs the
connection scenario. Set `ASSISTANT_NATIVE_APP_E2E_VERBOSE=1` only when the bounded milestone log
and failure diagnostics are insufficient.

## Development build efficiency

Vite resolves Assistant workspace packages directly from `src` during desktop
and mobile development. App `predev` hooks therefore do not rebuild package
`dist` trees, and Tauri does not watch those TypeScript package trees for native
process restarts. Production `prebuild` still compiles transitive workspace
dependencies so native bundles cannot consume stale package output.
The native acceptance harness compiles the desktop dependency closure once,
then invokes each app's `build:app` target; mobile does not rebuild core/UI a
second time.

Authenticated native fixtures are cached in an owner-only temporary file and
refreshed through Firebase when possible. This prevents repeated edit/test runs
from creating a new OpenRTC identity or exhausting the token-mint endpoint.
Set `ASSISTANT_NATIVE_APP_E2E_AUTH_CACHE` to an explicit isolated path in CI.
`--skip-build` is valid only when existing native bundles were compiled for the
exact same `ASSISTANT_NATIVE_APP_E2E_RUN_ID`; it must not reuse a bundle with
different device identifiers.

Hermes management uses deterministic adapter fixtures for documented API and
dashboard compatibility shapes, optimistic revision races, restart
idempotency, feature capability truth, and browser-safe execution. Real local
model validation is a separate bounded lane:

```bash
pnpm test:hermes:small-model:e2e
```

It uses the already-downloaded Qwen3.5 0.8B model by default, verifies Ollama
advertises completion, tools, and context metadata, then proves one exact
Hermes one-shot response in safe mode. The lane resolves the active managed
release record and checks the executable version before prompting, so an old
bootstrap binary cannot make an updated installation appear healthy. Safe mode
checks inference through Hermes; it does not prove live tool execution.

The static dev-loop contract in `scripts/tests/dev-loop-contract.test.mjs`
prevents that separation from regressing.

## End-to-end local model

This is a tier 4 operator lane. It runs the real desktop app with an isolated
product identity, installs Hermes, selects a Hermes-managed local model, and
answers a chat turn. Run it only at a release gate or after changing local
inference, the native conversation path, or Windows process handling. It must
not touch the owner's `app.openrtc.assistant.desktop` data.

1. Isolate the app with its own identifier: a shell crate outside the repo that
   calls `NativeProductIdentity::namespaced(...)` (see `apps/desktop/src-tauri`).
   The namespaced identity gives separate app data, keyring services, the
   single-instance lock and Fabric ports.
2. Build the frontend with `VITE_ASSISTANT_MANAGED_SETUP_VERSION=1 pnpm --filter @assistant/desktop build`,
   then run `pnpm hermes:bootstrap-sidecars`.
3. Install managed Hermes with `assistant_desktop_hermes_install`.
4. Send `local_runtime_status`, `local_runtime_auto_plan`, then
   `local_runtime_install` through `assistant_desktop_hermes_management_request`,
   and poll with `local_runtime_job`.
5. Run `local_runtime_select` with the backend and model ID.
6. `assistant_desktop_setup_prepare` must report `ready`, with verified turns for
   `default` and `assistant-companion`.
7. Send a turn from the composer and record the Hermes logs for that profile.

Clean up by stopping every process from the isolated identifier and deleting its
app data and keyring entries.

## Measuring call latency

Run `python scripts/voice-turn-report.py annotations.jsonl` against annotated
loopback recordings. Include one JSON object per attempted turn, including
those with no output. Record both sample offsets in the same recording.
Mark the end of user speech and the first intelligible reply, excluding filler.
Do not substitute a generated WAV timestamp or a playback callback.

```json
{"route":"phone-windows","phase":"warm","turnId":"a","status":"played","speechEndSample":16000,"firstMeaningfulSample":40000,"sampleRate":16000}
{"route":"phone-windows","phase":"cold","turnId":"b","status":"timeout"}
```

Use a unique opaque turn ID per route. Mark intentional interruptions
`cancelled`. Other outcomes are `missing`, `error`, `duplicate`, `stale` or
`timeout`. The example fails on purpose. The report returns a nonzero exit
code for any failed turn, fewer than 100 successful warm turns per route,
or warm nearest-rank p95 at or above two seconds. Cold timings and intentional
cancellations are separate. Retain the raw attempt count independently to
detect missing annotations. This check alone cannot establish model quality.
