# Assistant local control

`avatar` connects to the running desktop host over a local owner-only
endpoint. It is an administrative interface: a process running as the desktop
owner can inspect status, manage paired devices, and safely inspect or update
Avatar's configuration. It is separate from the optional Developer API, its
keys, network access and permissions. Do not expose the endpoint to other users,
containers or remote clients. Local processes running as the same OS user are
trusted; the endpoint does not isolate them from one another.

On macOS and Linux the socket is under the Assistant application data directory
in `ctl/control.sock`; its directory and socket are owner-only. On Windows the
local named pipe has an owner-only access control list and rejects remote
clients. `ASSISTANT_CTL_SOCKET` overrides the endpoint for both processes;
on Unix its parent must already be an owner-only directory, and on Windows it
must be a valid local named-pipe path. The desktop logs a startup error if it
cannot secure or bind the endpoint. Start the desktop before using the CLI.

Build with `cargo build --manifest-path apps/desktop/src-tauri/Cargo.toml --bin avatar`.

## Commands

- **Diagnostics & identity**: `doctor`, `device identity`, `setup status`,
  `hermes status`, `ollama status`, `capabilities`.
- **Paired devices**: `devices list`, `devices revoke <device-id>`,
  `devices restore <device-id> <revoked-at>`. To restore a device, first run
  `devices list` and pass its exact `revokedAt` value so an old restoration
  request cannot undo a newer revocation. `devices revoke` also revokes the
  device in the account's synced history for every device, including an old
  id this computer never paired. `devices restore` lifts it for every device;
  it fails, changing nothing, for an unknown device or an older `revokedAt`.
- **Profiles & model configs** (replicated on the signed `profiles` stream):
  - `profiles list`, `profiles put <json|->`, `profiles remove <template-id>`
    (`assistant-companion` cannot be removed).
  - `profiles status`: live busy/progress for every profile and open
    conversation on this desktop (open runs, streaming, approvals, and any
    background claim). Read-only. Prefer this over `config read` when asking
    who is working.
  - `model-configs list`, `model-configs put <json|->`,
    `model-configs remove <config-id>` (`default` cannot be removed).
  - `profiles remove` refuses a retired profile id such as `assistant-teto`:
    retired ids are listed in `crates/conversation-store/src/profile_lifecycle.rs`
    and are never synced or written again.
- **Chat history** (the signed `thread:<conversation>` stream; a
  conversation id is the profile id, `assistant-companion` for Avatar):
  - `history list <conversation> [--limit N]`: the newest N messages (default
    50), oldest first, as `messageId`, `role`, `createdAt` and a short preview.
    Read-only.
  - `history remove <conversation> <message-id>...` (agents: needs approval):
    removes 1–64 messages from that conversation on every device. It records
    one `message_removed` event; Hermes' session and memories are unchanged.
- **Files on the person's computers** (each off until turned on in Settings, This computer):
  - `files find <request> [--on <computer>]`: finds files for a request in the
    person's own words, through Fabric on every enrolled computer in reach, or on the
    one named ("my laptop", its name, "here"). Read-only. Returns `text`: names, folders and dates, never
    what a file says.
  - `files change <json|->`: `{"action":"copy"|"move","files":[…],"folder":"…"}`,
    `{"action":"rename","file":"…","name":"…"}`, `{"action":"delete","files":[…]}` or
    `{"action":"send","files":[…],"to":"<computer>"}`, with up to 25 files named as
    search shows them, and `"computer":"…"` when they are on another one. Moving,
    renaming and deleting wait for approval of the exact files, whoever asks. Nothing is replaced, and deleted files
    go to the system trash.
  - `files provider <endpoint>`, `files read <path>` and
    `files picture <path> <pixels>` are started by Fabric and the app. The last
    two open one file with limited memory and need no running app.
- **Local Ollama residency**:
  - `ollama residency get`, `ollama residency set <on|off>`.
- **Local engines** (this computer's Hermes built-in llama.cpp runtime):
  - `engines status`: the installed backend and build (`engineTag`), the build
    Hermes pins (`pinnedTag`), the oldest build Assistant's curated models are
    qualified on (`qualifiedTag`, b12969), `updateAvailable`, and any engine
    install job.
  - `engines update [--engine llamacpp] [--version bNNNNN]` (agents: needs
    approval): the Hermes built-in card's Update. It re-pins the build with Hermes'
    own `hermes pm lock --bump llamacpp-<backend> <N>`, run on the dashboard's
    interpreter so it writes the lockfile that Hermes reads, then starts
    Hermes' `POST /api/local-models/runtime/install`. Hermes installs the
    pinned build and restarts its llama.cpp server on it. Without `--version`
    it pins the qualified build unless Hermes already pins a newer one;
    versions older than b12969 are refused. Follow the returned `jobId` with
    `engines status`. Refused while Hermes is working.
  - `limits`: how much local models may use on this computer. `limits
    [--vram <25-95>] [--ram-free <GB|auto>] [--chats <1-8|auto>]` (agents: needs
    approval) changes the ones given and keeps the rest. `--vram` is the percentage
    of GPU memory for every local engine; the other two are Strata's. The model
    restarts between requests, about 20 seconds; `applied` turns true when it has.
    To lend the computer to other work, note what `limits` shows, lower it, and set
    the same values again afterwards.
  - `strata status`: Avatar's own Strata, its prepared models and its server.
  - `strata prepare <json|->`, `strata serve <json|->`, `strata stop`,
    `strata remove <model>` (agents: need approval): install and prepare a
    build, load it, unload it, or delete it. The request is `{model, family,
    build, window, parallel, diskBytes}` from the shared model catalog. Serving
    here stops Avatar llama.cpp, and `llama serve` stops Strata.
- **Trusted model pull & isolated smoke test**:
  - `models pull <ref>` (agents: needs approval): accepts only Ollama library
    references (`[namespace/]name[:tag]`) or Hugging Face GGUF references
    (`hf.co/<org>/<repo>[:<quant>]`), checks Ollama reachability and free
    storage (at least 2 GB), streams `/api/pull`, then loads the model. The
    result's `meetsHermes64k` is true only when the effective context is at
    least 65536: what `/api/ps` reports for the loaded model, else `num_ctx`
    capped at the model's native `context_length` from `/api/show`
    (`nativeContextLength`). Models such as qwen3 0.6B/1.7B (40960) or SmolLM2
    (8192) report false without being loaded, and `contextNote` says why.
  - `models test <model>`: isolated pre-switch smoke test against local Ollama
    that applies the same effective-context check (`numCtx`,
    `nativeContextLength`, `effectiveContext`, `meetsHermes64k`, `contextNote`),
    measures streaming
    `/v1/chat/completions` latency/throughput, and probes OpenAI tool calling
    without mutating profiles or model configs.
- **Configuration inspection, snapshots, and guarded apply**:
  - `config read`: returns active profiles, active model configs, local
    `ollamaResidency`, Ollama and Hermes status, device identity, and
    non-secret cloud provider summaries (`providerId` and `label` only), and
    `hosts`: every non-revoked desktop that has published a runtime snapshot
    (this computer first, `dataSource: "live"`; others `"synced"` with the
    snapshot's `updatedAt`), with GPU or Apple chip name, memory, free disk, OS
    version (macOS version, Windows build) and NVIDIA driver and CUDA version
    where the computer reports them. `config read --hosts` returns only that
    array.
  - `config snapshot create [--label <name>]`, `config snapshot list`,
    `config snapshot show <id>`, `config snapshot restore <id>`: stores
    owner-only logical JSON snapshots under `<appData>/config-snapshots/`.
    Restore re-authors signed replica entries and updates local residency; it
    never copies or overwrites raw SQLite files.
  - `config apply <json|->`: creates a pre-apply snapshot, optionally runs
    `models test <testModel>` before mutating anything, applies `modelConfigs`,
    `profiles`, and `ollamaResidency`, verifies runtime health and read-back,
    and automatically restores the pre-apply snapshot if verification fails.

- **Avatar's Hermes skills**:
  - `skills status`: each managed skill in the default home and every
    profile: installed and bundled version, and `current`, `missing`,
    `deleted`, `outdated`, `outdated-local-edit` or `local-edit`.
    `doctor` includes the same report.
  - `skills reset [<skill>]` (agents: needs approval): reinstalls the bundled
    copy everywhere, including over owner deletions and edits. An edited copy
    is kept beside it as `SKILL.md.local-<version>-<time>.bak`.

- **The avatar's body**:
  - `motion list`: built-in and saved motion scripts.
  - `motion play <name|json|file.json|-> [--seconds N] [--save]`: plays a
    built-in or saved motion by name, or a new motion script (the format is in
    the `assistant-avatar-motion` skill). `--save` keeps a script under
    `<appData>/avatar-motions/<name>.json` (64 KiB each, 200 at most) so later
    calls can play it by name. Built-in names cannot be saved over. A motion
    that needs it standing makes it get up, act and sit back down.
  - `motion play move-window|carry-window|resize-window|put-window-back`: she
    does it to the front window in plain view, and the command returns when it is
    done or says why not. It needs **Let Avatar move my windows** or Hobbies.
  - `motion stop`, `motion remove <name>`.
  - `drive <json|->`: shows one step of computer use that Hermes is doing
    (Windows). `{"stage":"aim","action":"click","pid":123,"screen":[x,y,w,h]}`,
    then `done` or `failed`, then `{"stage":"end"}`. Name the window with
    `windowId`, `title`, `pid` or `app`; place the control with `screen`
    (screen pixels) or `point` and `size` (a point on a screenshot of the
    window). It only animates: it cannot click, and unknown fields such as
    text are refused. Avatar's Hermes plugin calls it; agents do not need to.
  - `background <explore|research|clear> [--seconds N]`: shows that it is
    doing work of its own (reading or investigating poses while idle) until
    the timeout (default 600 s) or `clear`. Scheduled Hermes jobs call it
    from their pre-run script.
  - The avatar window must be open; calls time out after 10 s.

- **Startup**: `launch-at-login [on|off]` (agents: turning it on or off needs
  approval) reads or sets whether Avatar starts hidden in the tray at login.

- **The Avatar window** (anything the UI can do):
  - `ui state`: what the window shows: page, readiness (`status`, `hermes`,
    `setup`, `modelRoute`: `ready`, `missing`, `legacy`, `checking` or
    `error`), whether the message box takes messages (`composer.ready`), why
    it reads Running (`busy`: open runs, streaming replies, pending prompts),
    the walkthrough step, the open conversation and any notice. Read it to verify
    a change the way the owner would see it.
  - `ui actions`: every action `ui call` accepts, with its arguments.
  - `ui call <action> [<json>|-]` (agents: needs approval): runs the action
    in the window with the same code its button or setting runs. Named actions
    cover what has no other entry point: `prompt.send`, `prompt.cancel`,
    `conversation.openAssistant`, `workerThread.open`, `workspace.snapshot`,
    `view.open`, `onboarding.complete|skip|completeAll|restart` and
    `devices.reconnect` (the explicit Retry connection trigger, never a
    timer). `bridge.<name>` calls any `tauriBridge` export and
    `replica.<method>` any replication store method, both with a JSON array of
    arguments; a replica call also refreshes the window's views.
    `invoke.<command>` calls any Tauri command the window's capability allows,
    with its argument object. A new setting or button is reachable here as
    soon as the window can run it; add a named action only for logic that
    lives in a React component.
  - The window must be open (it may be hidden). Reads time out after 30 s and
    calls after an hour.

Commands return JSON; failures go to stderr and exit nonzero.

## Owner approval for agents

Avatar verifies callers using the OS. On Windows it checks the connecting
process against Avatar's job object. On macOS and Linux it obtains the peer PID
from the Unix socket and checks the guardian and tracked process groups as well
as the OS parent chain. This covers Avatar-managed Hermes and Fabric processes
and their descendants even when `ASSISTANT_CTL_CALLER` is unset. Avatar requires
approval for changes when it cannot verify the Unix caller. The check uses the
process group and ancestry present when the connection is accepted. An agent
running outside both can identify itself with the caller marker.

The endpoint holds an agent's change until the owner answers the approval card
above the composer. The card shows the exact command and the configs and
profiles it touches.

- Needs approval: `models pull`, `config apply`, `config snapshot restore`,
  `model-configs put|remove`, `profiles put|remove`, `ollama residency set`,
  `devices revoke|restore`, `engines update`, `skills reset`, `ui call`,
  `strata prepare|serve|stop|remove`,
  `launch-at-login on|off`.
- Free: every command that only reads (including `skills status`,
  `ui state` and `ui actions`), plus `models test`,
  `config snapshot create|list|show`, `motion`, `drive` and `background`.
- An approval is bound to the digest of the exact request, is single use, and
  lapses after 150 seconds (`ASSISTANT_CTL_APPROVAL_TTL_SECS` overrides it).
  Denied or unanswered commands exit nonzero with a message the agent can relay,
  and nothing changes.
- A verified owner terminal outside Avatar's managed process tree can run
  changes directly.

## Background profiles

Use `avatar activity` to inspect local idle time and blockers. Hermes pre-run
scripts use `avatar activity admit <curiosity|personality> --idle <seconds>`
and `avatar activity release <curiosity|personality> <run-id>` to reserve and release work.
During free time (**Hobbies** in settings) the `curiosity` profile's plugin runs `avatar mind offer <run-id>`,
`avatar mind choose <json|->` and `avatar mind finish <json|->`, and
`avatar activity doing curiosity <run-id> <word>` to show the kind of step. The word is
`choosing`, `searching`, `reading`, `writing`, `tinkering`, `stuck`, `pleased` or `again`;
anything else is refused, and so is a run that no longer holds its claim.
Use `avatar profiles status` (and the `avatar_profiles_status` Hermes tool on
every profile) for live per-profile busy state; do not infer it from
`config read` or the settings card.
Use `avatar mind` for the local review queue, `avatar mind context` for the
conversation summary and `avatar mind interests` for topics. Owner operations
include `avatar mind accept <id>`, `avatar mind reject <id>`,
`avatar mind forget <id>` and `avatar mind reset <scope>`. Reset scopes are
`mood`, `interests`, `hobbies`, `learned` and `all`. `hobbies` erases every activity,
the notebook, the files and their Hermes sessions.

Admission returns a unique `runId`. The Personality gate passes it to
`avatar mind conversation <run-id>`. Result tools must include the same
`runId` in their JSON. Expired or cancelled runs cannot save results or
release a later run, even when both runs belong to the same profile.
