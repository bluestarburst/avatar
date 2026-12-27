# Contributing

Assistant is a standalone product workspace. Core/browser tests and
desktop/mobile development use published OpenRTC packages and crates by
default.

## Product Decision Filter

Read [ARCHITECTURE.md](ARCHITECTURE.md) and [AGENTS.md](AGENTS.md) before
changing agent, automation, voice, computer-use, model, memory, skill, profile,
or tool behavior.

Every such change must identify:

1. whether Hermes already implements it and which documented interface the
   adapter will call;
2. why the change is cross-device orchestration rather than a duplicate
   single-device feature;
3. the authoritative owner, stable target identity, expected revision, and
   action-bound ACK;
4. offline, restart, revocation, and deterministic-test behavior.

Hermes remains the owner of profiles, cron execution, wake word, continuous
voice, computer use, memory, skills, built-in tools, and the agent loop. Fabric
owns additional/remote MCP capabilities. OpenRTC owns discovery and connection
lifecycle. Do not fill an adapter gap with another Assistant-owned subsystem.

## Local In-Memory Setup From Zero

Use this path for core/runtime work that does not need multiple physical
devices.

```bash
git clone https://github.com/bluestarburst/avatar.git
cd avatar
corepack enable
pnpm install
pnpm mode
pnpm check
pnpm test
```

No `.env` file is required for in-memory unit tests.

## Hosted Multi-Device Setup

Run pnpm setup for official client defaults. See [configuration](docs/environment.md) for overrides and safety guidance.

Never create `VITE_OPENRTC_SECRET_KEY`. Desktop and mobile app builds do not
need an OpenRTC server secret or OpenRTC-owned Firebase configuration. The
Assistant backend issues a five-minute ES256 assertion from its own authenticated
session; OpenRTC exchanges it for a device-bound capability.

Run hosted checks:

```bash
pnpm test:connection:fast
pnpm test:conversation:fast
pnpm test:e2e:native-builds
```

Hosted and native-app harnesses reject emulator variables, internal OpenRTC
project overrides, staging/local API origins, and placeholder keys for
behavioral tests. Parent-shell variables do not silently turn an Assistant lane
into an OpenRTC platform-development lane.
During implementation, stop after the cheapest relevant green lane. Follow
[the test strategy](docs/testing-strategy.md) before starting native app or
physical-device testing.
Start with `pnpm test:changed:plan`, then `pnpm test:changed`. Native acceptance
is always an explicit follow-up; use the narrow recommended scenario instead
of the full recovery lane.

## Desktop And Mobile

```bash
pnpm dev:desktop
pnpm dev:mobile
pnpm check:rust
```

These commands use published `openrtc-tauri` and `openrtc-tauri-plugin`
artifacts.

For a native desktop debug session that pairs with real devices, use:

```bash
pnpm setup
pnpm build:packages
pnpm hermes:bootstrap-sidecars
pnpm debug:desktop:native
```

On macOS this builds and launches `Avatar Dev.app` under
`apps/desktop/src-tauri/target/debug/bundle/macos` using the packaged Dock
icon. It leaves `/Applications/Avatar.app` alone. Use `pnpm debug:desktop:bundle`
to reopen the last debug bundle without rebuilding. Debug builds use the
`app.openrtc.avatar.desktop.dev` identifier, with their own data folder, device
identity and ports. The launcher still refuses to start while another copy is
running. For live reload use
`pnpm debug:desktop:live`. That runs Tauri's bare `assistant-desktop` process
with its raw development icon. Passing Tauri dev flags to the native command
also selects live reload. Windows and Linux use the same development identifier during live reload.
For CLI calls to the development host set ASSISTANT_CTL_SOCKET to
`\\.\pipe\openrtc-avatar-dev-ctl` on Windows or the absolute path to
`control.sock` in the debug credential directory on Unix. An explicit override
must match in both processes. Development startup skips automatic T3 provider
refresh so it cannot replace the installed app's provider paths.

For official maintainers. Release builds need the Fabric sidecar, built from the public [Fabric source](https://github.com/bluestarburst/fabric). To replace the real `/Applications/Avatar.app` install, build a **release**
bundle (with repo-root `.env` and a Vite `build:app`), then:

```bash
pnpm desktop:install:macos -- --from-workspace
```

That script refuses debug paths, MacOS-only copies, missing `index.html`, and
binaries without a baked OpenRTC public key. Do not hand-copy into Applications.

This launcher loads the Assistant-owned `.env` for the native process and
stores only the debug host signing identity under
`~/.openrtc-assistant/debug-credentials` with owner-only permissions. It
avoids repeated macOS Keychain password prompts when debug rebuilds change the
app signature. Release builds ignore the launcher and continue to require the
OS credential store. Set `ASSISTANT_DEV_CREDENTIAL_DIR` to override the debug
directory; that override is rejected by non-debug desktop builds.

## Website

`apps/avatar-web` builds avatar.openrtc.app: the landing at `/` and the
browser app at `/app/`, which is the current phone app built from
`apps/mobile` source. Every deploy rebuilds both, so the browser app always
matches the commit you deploy.

```bash
pnpm --filter @assistant/avatar-web dev   # http://127.0.0.1:4590/ and /app/
pnpm avatar:web:deploy:dry-run            # test, build, check, wrangler dry run
pnpm avatar:web:deploy                    # publish, then verify the live site
```

The deploy reads the public client values (`VITE_OPENRTC_API_KEY`,
`VITE_ASSISTANT_FIREBASE_*`) and `CLOUDFLARE_ACCOUNT_ID` from the repository
variables, so a local `.env` never reaches production. Wrangler needs a login
or `CLOUDFLARE_API_TOKEN`. `scripts/verify-avatar-web.mjs` then checks that
the live landing, web app entry script and headers equal the local build.
The **Avatar website** workflow runs the same script; dispatching it needs
owner approval.

## OpenRTC Source Co-Development

Use the full workspace only when changing OpenRTC native bridge code and
Assistant together:

```bash
git clone --recurse-submodules https://github.com/bluestarburst/openrtc-workspace.git
cd openrtc-workspace
corepack enable
pnpm install
pnpm --dir assistant test:workspace:openrtc-native-contracts
```

Do not copy Plutonium, portfolio, notebook, sample-game, proxy, or boilerplate
credentials into Assistant.

## Validate Before PR

```bash
pnpm mode
pnpm check
pnpm test
pnpm build
pnpm check:rust
```
