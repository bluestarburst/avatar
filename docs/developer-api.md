# Developer API (optional model sharing)

Status: local gateway and Settings implemented for **raw model inference**.
Hermes agent routes exist in the gateway but the host supplies no agent target
yet.

This is a separate, off-by-default HTTP entry point for third-party LLM tools
that have no Assistant/Avatar install, account or OpenRTC SDK. It does **not**
replace, proxy or gate the normal host/client path: Assistant and Avatar
clients keep using their authenticated OpenRTC connection to the selected host,
and turning the Developer API on or off does not restart or alter chat, model
access, approvals or synchronization.

## Using it

1. **Settings → Developer → External API → Let other apps use my models.** Assistant binds
   `127.0.0.1` only, on the chosen port (default `18434`; `0` picks a free port
   and the actual endpoint is shown). A busy port is reported, never replaced.
2. Under **Shared models**, select the models to expose. Enrolled devices can also use the running Avatar llama.cpp model. Nothing is
   shared by default, and the shared set is independent of the chat model.
3. Under **Client keys**, name a key, choose its models, limits and expiry
   (up to one year) and **Create key**. The secret is shown once; only a
   SHA-256 verifier is stored.
4. Point a client at the base URL shown under **Connect a tool**:

| Client | Base URL | Key header |
| --- | --- | --- |
| OpenAI SDK / compatible | `<base>/inference/v1` | `Authorization: Bearer <key>` |
| Anthropic SDK | `<base>/inference` | `x-api-key: <key>` |

```sh
curl http://127.0.0.1:18434/inference/v1/chat/completions \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"model":"qwen3.5:0.8b","messages":[{"role":"user","content":"Hello"}]}'
```

Routes: `GET /inference/v1/models` (filtered to models both shared and granted
to the key), `POST /inference/v1/chat/completions`, `POST /inference/v1/messages`.
`POST /inference/v1/responses` returns `501 unsupported_endpoint` until the
installed Ollama passes a Responses qualification. Any other authenticated path is `404`.
Responses and SSE frames come from Ollama unchanged. Errors from the gateway use
`{"error":{"type":"developer_api_error","code":…,"message":…}}`.

“Inference” returns model output, including function calls the caller defined,
without running any of them on the host.

## Reaching it from another machine

The listener is loopback-only. This section is only for **third-party tools**
that have no Avatar install. Assistant/Avatar clients must **not** use this
HTTP share for cross-device models — they use enrolled inference over Avatar's
OpenRTC mesh instead (see [ARCHITECTURE.md](../ARCHITECTURE.md)).

To expose the Developer API from elsewhere for non-Avatar tools, forward the
port yourself (router/port forward or an HTTPS reverse proxy), then optionally
enter the resulting HTTPS URL in Settings so examples use it. That URL is
labelled **unverified**: Assistant never infers public reachability from the
local listener. The API key is required regardless. TLS terminates wherever you
put it, so this is not end-to-end encryption from the calling tool to this
computer. Do not treat the separate OpenRTC Proxy product as part of Avatar
mesh or enrolled inference.

## Guarantees enforced by the gateway

- Every request is authenticated and checked against the key's grants, expiry and
  revocation; a denied request makes **zero** upstream calls.
- The caller cannot select providers, base URLs, headers, or other Ollama routes
  (no pull/delete/management). Redirects are never followed; caller credentials
  and browser headers are never forwarded to Ollama.
- Per-key requests/minute and simultaneous requests, plus host-wide concurrency,
  body size (default 256 KiB), request duration (default 300 s) and a 32 MiB
  response cap. Query strings are rejected.
- Browser calls need an exact origin in the allow list; otherwise `403`.
- Un-sharing a model, revoking or expiring a key, disabling the API or **Stop
  sharing** ends active raw streams. Ollama keeps owning model loading and
  scheduling; the gateway only limits API admission.
- Storage is `developer-api/developer-api.json` under the app's local data
  directory, mode `0600`, guarded by an exclusive lock so a second process cannot
  become a competing writer. It holds settings, key metadata and verifiers only —
  no prompts, replies or secrets. Activity counters are in memory.

## Agents (not yet offered)

The gateway implements key-scoped Hermes routes (`/agents/<alias>/v1/…` for
chat completions, runs, events, stop, optional approval and Responses) with
ownership binding so one key cannot read another's runs, sessions or responses.
The desktop host does not yet start a qualified Hermes API server for a profile
and supplies no agent targets, so Settings shows no agent toggle and
`/agents/…` returns `403 agent_denied`. Qualify the installed Hermes API
capabilities, add a dedicated profile target in `developer_api.rs`, then prove
pending-approval and stop behaviour against Hermes before enabling.

## Developer checks

```sh
pnpm test:developer-api                                  # gateway contract tests
DEVELOPER_API_TEST_MODEL=qwen3.5:0.8b \
  cargo test --manifest-path crates/developer-api/Cargo.toml \
  --test live_ollama -- --ignored                        # needs a serving Ollama
pnpm --filter @assistant/desktop exec vitest run tests/developer-api-settings.test.tsx
```

The live test never downloads a model or starts a daemon.

## T3 Code agents

Open T3 Code once, then use **Settings → Developer → Use in T3 Code** in Avatar.
Enable Hermes, OpenCode or Pi individually. Each switch adds a local ACP provider
to the default T3 Code installation. Select the Avatar provider in a new thread.
The initial model can appear as Default while T3 Code discovers agent models.

Hermes uses Avatar’s managed home. By default, OpenCode and Pi resolve a
reachable loopback OpenAI-compatible URL from that home at process launch:
the configured Hermes default first, then Avatar llama.cpp and other local
providers if the default port is down. Turning a switch on needs a selected
model, not a running one. A new session waits up to a minute for the engine to
load, so keep a local engine running. A new
session picks up a model change when its agent process starts. Avatar uses its
OpenCode installer and ignores remembered OpenCode paths that belong to another
OS. Pi uses a private Node.js 24.14.0 runtime, Pi 1.10.0 and pi-acp 0.0.36.
First setup needs network access. Avatar refreshes enabled provider commands on
startup.

These switches grant local agent and tool access independently of HTTP grants.
They do not export HTTP client keys or cloud credentials to T3 settings.
Disconnect removes the entry for new sessions. Existing sessions continue.

### Use a model on another computer in OpenCode

1. On the computer running the model, enable the Developer API and share the model. In **Settings → Computer → Sharing**, turn on **Share models with my devices**. This allows your enrolled devices to use the shared models.
2. On the computer running T3 Code, open **Settings → Developer** and choose the enrolled computer under **Run OpenCode models on**. Turn on **OpenCode** under **Use in T3 Code**.
3. Start a new **Avatar · OpenCode** session. The launcher reads the host’s shared catalog at startup. The first shared model is the default. If the host is unreachable, discovery fails without sending your prompts elsewhere.

Keep Avatar running on both computers. OpenCode runs locally and sends prompts and tool results to the chosen computer through Avatar’s authenticated loopback adapter. Avatar carries the requests over the existing OpenRTC session. No VPN, SSH tunnel, public listener or remote API key is required.

Switch off the host selection to return new sessions to the local model. The adapter supports model discovery and chat completions. Enrolled inference v1 buffers the entire response before delivery, including streaming responses. Each encoded request and response must fit in 256 KiB.

To diagnose a connection, run `avatar ui call inference.status '{}'` on the
client. The result lists connected devices, current enrollment and advertised
hosting without prompts or credentials. An enrolled device can be connected
without offering inference. Check the running host build and the hosting switch
before changing the model. Model discovery has its own capacity and a 15-second
mesh deadline, so two running completions cannot block an ACP session probe.
