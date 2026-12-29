# Assistant agent guide

Current facts are in [ARCHITECTURE.md](ARCHITECTURE.md). When something stops
being true, change or delete the doc in the same change. Do not mark it
superseded; git history keeps it.

For contributor debug builds run `pnpm setup` and follow CONTRIBUTING.md. Only official release builds bundle Fabric.

## Desktop rebuild / install — mandatory

**Read this before any rebuild, `tauri build`, backup/replace of
`%LOCALAPPDATA%\Avatar` or `/Applications/Avatar.app`, or a Mac/Windows
desktop install.** Skipping it is how agents keep shipping Setup paused /
“Conversation could not be loaded” and then rediscovering the same fix.

A local Avatar desktop binary replace is a **release install**, not a debug
loop. Canonical gates live in `apps/desktop/src-tauri/build.rs`,
`scripts/lib/desktop-install-guard.mjs`, and
`scripts/tests/desktop-release-build-gates.test.mjs`.

### Never do these

- Do **not** `cp`/`ditto` a `target/debug` bundle (or `Avatar Dev.app`) into
  `/Applications/Avatar.app`.
- Do **not** copy only `Contents/MacOS/assistant-desktop` (or `avatar`) over
  an installed app. That drops the packaged Vite frontend and leaves a blank
  or broken window while ctl still binds.
- Do **not** rebuild without the repo-root `.env` `VITE_OPENRTC_API_KEY`; the
  binary then panics at launch with an invalid OpenRTC public key.
- Debug on macOS with `pnpm debug:desktop:native` only. That builds
  `Avatar Dev.app` under `target/debug/bundle/macos` with identifier
  `app.openrtc.avatar.desktop.dev` and **leaves** `/Applications/Avatar.app`
  alone.

### Checklist (do in order)

1. **Check it is idle, then back up** the installed app/exe. `avatar activity`
   must show an empty `blocking` and `voiceActive: false` immediately before
   the app is stopped; `avatar ui state` does not report calls.
2. **Build release with frontend.** From the Assistant root: ensure `.env`,
   `pnpm --filter @assistant/desktop run build:workspace-deps`,
   `pnpm --filter @assistant/desktop run build:app`, then
   `pnpm --filter @assistant/desktop exec tauri build` (updater signing may
   fail after the `.app` is produced; the
   `target/release/bundle/macos/Avatar.app` is still the install source).
3. **Install only through the gate.** macOS:
   `pnpm desktop:install:macos -- --from-workspace` (or pass the release
   `.app` path, or the notarized `Avatar.app` in a mounted public DMG). It refuses debug paths, a missing `assistant-desktop` or
   `avatar`, and binaries without the embedded frontend or a baked
   `pk_live_`/`pk_test_` key. Do not hand-roll `ditto` into `/Applications`
   unless that script cannot run and you still satisfy every refusal check.
4. **Managed setup must be baked in.** `build.rs` emits
   `VITE_ASSISTANT_MANAGED_SETUP_VERSION=1` as `cargo:rustc-env` so
   Finder/Start-menu launches still run Hermes profile refresh. A **release**
   build with `VITE_ASSISTANT_MANAGED_SETUP_VERSION=0` **hard-fails** at
   compile time. A shell export alone is not enough: without the bake-in and
   `cargo:rerun-if-env-changed`, an incremental `tauri build` can keep a
   binary whose `assistant_setup::launch` silently no-ops.
5. **Native harness defaults on.** `ASSISTANT_HERMES_NATIVE_HARNESS_VERSION`
   also defaults to `1` via `build.rs` (`=0` only for explicit debug
   rollback). Without it, model settings fall back to the legacy ACP path.
6. **Sidecars present.** `apps/desktop/src-tauri/binaries/` must contain
   platform-triple `fabric`, `uv`, and `rg` before release `tauri build`
   (`pnpm hermes:bootstrap-sidecars`, `pnpm fabric:bootstrap-sidecar`, or
   copy known-good binaries). Release panics if Fabric is missing or lacks
   owner-token markers.
7. **Preserve Hermes app data.** Do not wipe
   `~/Library/Application Support/app.openrtc.avatar.desktop` (macOS) or the
   Windows Avatar local data tree when replacing the binary. The conversation
   Hermes id is `assistant-companion` (not `assistant-teto`; Teto is only
   personal SOUL/VRM/voice data). An emptied or tombstoned
   `hermes/home/profiles/assistant-companion` makes setup-policy return
   `404: Profile 'assistant-companion' does not exist` and shows the **same**
   Setup paused / conversation-load UI. Restore that profile from backup
   before blaming build flags. Check `hermes/home/runtime/setup-policy.log`.
   Never install a pre-rename `assistant-teto` binary on a machine already
   migrated to `assistant-companion`.
8. Prefer a clean worktree from `origin/main`. The install script records
   the version and source in `install-info.txt` in the app data folder, never
   inside the signed app. After relaunch: Hermes ready, the
   main window paints, `avatar ui state` answers, and at least one
   conversation loads.

### Recurring failure signature

UI: “Hermes could not qualify configuration…”, Setup paused, “Conversation
could not be loaded”, while Hermes looks installed and transcripts exist on
disk. Causes agents hit repeatedly: (a) managed-setup gate not baked /
stale incremental binary, (b) missing Fabric sidecar, (c) emptied
`assistant-companion` profile (or a main/`assistant-teto` binary on a
companion-renamed machine), (d) debug/`Contents/MacOS`-only overwrite of
`/Applications/Avatar.app` so the frontend never loads. Fix the matching
cause; do not reset the user’s Hermes home to “try again.”

## Ownership

- Hermes owns its agent loop, profiles, sessions, memory, skills, cron, voice,
  computer use, built-in tools and model providers. Assistant integrates them
  through Hermes' public edges and does not rebuild them. Before adding a
  Hermes-facing feature, name the public operation in the pull request.
- OpenRTC owns device discovery, transport and connection lifecycle. Assistant
  adds no retry timers, connection state or route selection. Before changing
  discovery, managed sessions, link handling, retry or peer projection, read
  `../openrtc/docs/architecture/lifecycle-ownership-contract.md` and
  `application-security-and-delivery-contract.md`. In a standalone checkout, read
  the ownership sections of the installed `openrtc` package README.
- Fabric owns additional MCP tools. Assistant does not advertise them in
  presence and does not add a tool registry, executor or audit log.
- Assistant owns device enrollment, the conversation protocol, approval UX,
  transcript projection, the UI and its own llama.cpp engine (Avatar
  llama.cpp), which reaches Hermes only as a custom endpoint. It consumes
  published OpenRTC packages.

## Enrolled inference — never OpenRTC Proxy

Cross-device model access (Mac client → Windows-Host host, OpenCode/T3, etc.)
uses **only** Avatar's enrolled inference path: the client's loopback OpenAI
adapter forwards HTTP over Avatar's existing OpenRTC mesh
(`assistant.inference.v1` / `inference.request`) to the opt-in host. That mesh
is already the authenticated device connection inside Avatar.

**Never** use the separate OpenRTC Proxy product (`proxy-rs`, Proxy.app,
`OpenRTCProxyVpn`, proxy-vpn-helper) for Avatar mesh, enrolled inference, or
Mac↔host model traffic. Do not diagnose, restart, or depend on Proxy logs for
this path. Proxy is unrelated tooling. SSH/VPN port forwards are also not this
path.

## No legacy compatibility

Delete an old system instead of migrating or shimming it. Adopt only state that
Hermes owns.

## Build and verification

- For floating VRM motion changes, run `pnpm avatar:review <motion>`, adding
  `--compare HEAD` for uncommitted work, or `pnpm avatar:review flight` for
  airborne and seated poses. In T3, pass the printed HTML path to
  `html_preview`, then `html_render` with the measured height. See
  [motion review](packages/avatar-presentation/docs/humanoid-motion.md). Keep
  captures local and out of git.
- Local rebuilds and relaunches are authorized, including on the connected
  Windows host. Do not ask for each one. Before replacing a desktop install,
  follow **Desktop rebuild / install — mandatory** above.
- GitHub Actions runs or reruns, pushes or tags that trigger workflows,
  spending and release publication need explicit owner approval.
- Run the basic tests: the tests for the files you touched, plus one check of the
  real app for behavior changes. `pnpm test:changed:plan` names the lanes. Do
  not run load tests, simulators or repeated full suites unless asked.
- Stop every process you start.

## Environments

- Assistant is a standalone consumer. Use published OpenRTC packages and the
  managed OpenRTC platform. Sibling source and OpenRTC staging are not
  dependencies.
- The gitignored repo-root `.env` (see `.env.example`) holds only public client
  values and local process settings. Keep `OPENRTC_SECRET_KEY`, provider API
  keys, service accounts and signing material in the secret store.
- Assistant's dev, staging and prod identities are its own. Never reuse
  Plutonium, Portfolio or OpenRTC operator credentials.
