---
name: assistant-self-config
description: Inspect all connected desktop hosts' hardware and free storage, research and evaluate high-performance local LLM engines and fastest fitting quantized models per host, smoke-test candidates, and safely update Avatar's local models, profiles, model configs, and residency using the `avatar` CLI and BeautifulUI settings/approval cards.
version: 0.8.2
platforms: [linux, macos, windows]
---

# Avatar self-configuration

Use this skill when the user asks to inspect, explain, tune, upgrade, switch, or roll back Avatar's models, profiles, model configs, or Ollama residency ("Keep the model ready"), OR when the user asks to evaluate, download, or set up a new high-performance local LLM engine or find the fastest quantized models that fit their desktop hosts.

## Scope and boundaries

- Supported configuration targets via `avatar`: local Ollama library models (`[namespace/]name[:tag]`), Hugging Face GGUF models (`hf.co/<org>/<repo>[:<quant>]`), replicated profile templates (`profiles`), replicated model configs (`modelConfigs`), and per-computer Ollama residency (`ollamaResidency`).
- **Preferred high-context paths on NVIDIA 20–24+ GB hosts:**
  1. **Strata v0.2.40+ with Qwen4-35B-A3B (`GSQ-RCO-IQ3_XXS`, `--batch 4`, 256K ctx, MTP, vision):** Qualified for multi-profile concurrent Hermes serving (~245 tok/s single, ~146 tok/s 4-profile concurrent @ 130K total context on RTX 4090, 99.9% multi-turn KV cache reuse). This is the default on Windows and Linux PCs with an NVIDIA card of 20 GB or more: Avatar installs and runs it from automatic setup, the Strata card, or `avatar strata status | prepare <json|-> | serve <json|-> | stop | remove <model>`. It is separate from a Strata the owner runs, which Avatar auto-detects on `127.0.0.1:8080` (or a custom port in Settings → Local engines → Strata). Both register across all Hermes profiles. Strata and Avatar llama.cpp take turns on the GPU: serving on one stops the other.
  2. **Avatar bundled llama.cpp (`avatar-llama`) / Hermes built-in llama.cpp (CUDA)** with GSQ-RCO or Unsloth Dynamic GGUFs (for Qwen4 35B-A3B: `GSQ-RCO-IQ3_XXS` at 256K or `UD-IQ4_XS` at 128K+, Engram/`per_layer_token_embd` off GPU, MTP draft 2, q8_0 KV, flash attention). Prefer Strata or llama.cpp over Ollama for agent profiles when the host can run them — Ollama's smaller default windows cause 64K compression thrash.
  3. **Bring your own local engine (BYOE):** Any local OpenAI-compatible server (`qwengine`, LM Studio, vLLM, SGLang, external Ollama, `ik_llama.cpp`, `mlx-lm`, custom `/v1` server) can be connected directly in Settings → AI providers → **Add your own** (auto-probes `/health`, `/v1/models`, `/props`, registers context + vision across all Hermes profiles, and runs a Hermes streaming + tool-calling check).
- High-performance local LLM engines (such as `qwengine` / `satellitedown/qwengine`, `Strata` / `Niko1221/Strata`, `Edge0` / `Edge0-AI/Edge0`, `EdgeLLM` / `NVIDIA/TensorRT-Edge-LLM`, `llama.cpp`, `ik_llama.cpp`, `mlx-lm`, `vLLM`, `sglang`, or any newly released local engine): **never blindly refuse nor blindly download/compile an engine without hardware verification.** Always inspect **all connected/synced desktop hosts** first, verify compatibility against primary sources via `@researcher`, get explicit owner approval via an `assistant-approval` card, and smoke-test `/v1/chat/completions` streaming, tool calling, and 64K context on the compatible host before wiring the endpoint into Hermes/model configs. `qwengine` needs Linux x86_64 + Blackwell (`sm_120a`) + ≥32 GB VRAM — refuse it on Windows Ada (RTX 4090 24 GB) and point to the llama.cpp Unsloth path above instead.
- To free this computer's GPU and RAM for other work, `avatar limits` shows how much local models may use and `avatar limits [--vram <25-95>] [--ram-free <GB|auto>] [--chats <1-8|auto>]` changes it (needs approval). Note the values it showed first, and set those same values again when the work is done.
- Anything else the Avatar window can do — finish the walkthrough, send or stop a message, change a setting that has no command above (voice, speech, avatar mode, Developer API, runtime selection, Hermes and Ollama installs) — goes through `avatar ui call <action> [<json>]` (see "Driving the Avatar window" below). Never ask the owner to click something an action can do.
- Always go through `avatar`, which is on Hermes' `PATH` and talks to the running desktop host over its local owner-only endpoint. Never edit SQLite databases directly, copy raw `.db` files, or read/print cloud provider secrets (`config read` returns only `providerId` and `label` for cloud providers).
- **Cloud / API-key providers belong only in Avatar.** Add or remove them through Settings → AI providers (or `avatar` when it authors the shared `providers` stream). Never edit Hermes' `config.yaml`, custom endpoints, or API keys by hand, and never create a second Hermes home, SSH tunnel, or launchd/cron job that points one Avatar computer at another. Models on another enrolled desktop are reached through model configs and Avatar's device link, not a LAN/SSH URL. Avatar keeps every desktop's Hermes API-key list equal to the synced account list and disconnects extras.
- From Avatar's conversation profile (`assistant-companion`), read settings and multi-host hardware/storage with the `avatar_settings_read` tool (the app shows the card) instead of a shell, hand off model/engine research to `@researcher` via `message_agent`, and hand off `avatar` mutations or approved engine setup to an execution teammate (`@builder` or `@orchestrator`) via `message_agent`, while presenting the BeautifulUI `assistant-settings-form` and `assistant-approval` cards directly in Avatar's chat.

## Step 1: Inspect settings and ALL connected/synced desktop hosts (MANDATORY)

**Multi-host hardware & storage inventory is MANDATORY before recommending ANY model or engine.**

Start by reading the real state on this computer and all synced desktop hosts:

```sh
avatar config read --hosts
```

`--hosts` returns only the `hosts` array, which is all a hardware or engine question needs. Plain `avatar config read` returns the whole configuration (profiles, model configs, cloud providers) and is several times larger; use it only when you need those.

(From Avatar's conversation profile, use `avatar_settings_read` for a settings card. For research, ask Research to run the command itself and use its structured result.)

Inspect the returned JSON — especially the full `hosts` array covering **every connected/synced desktop host** (not just this computer):
- `hosts`: every non-revoked desktop host that has published its hardware (local host first, followed by synced remote desktops). Devices that never published a runtime snapshot are omitted: there is nothing to report about them.
  - `deviceId`, `displayName`, `local` (`true` for this computer, `false` for synced remote desktops)
  - `dataSource`: `live` for this computer; `synced` for a remote desktop. Treat its Ollama reachability, installed models, and free disk as last known. A synced snapshot does not establish a current connection.
  - `platform` (`windows` | `macos` | `linux` | `null`), `arch` (`x86_64` | `aarch64` | `null`)
  - `hardware`: `gpu` (the exact GPU or Apple chip name), `vramBytes`, `ramBytes`, `memoryKind` (`dedicated` | `unified` | `host` | `null`), `arch`, `osVersion` (macOS version, Windows build or Linux release) and `gpuDriver` (NVIDIA driver and CUDA version). A missing field means unknown: say so, never fill it in.
  - `vramBudget`: `maxVramPercent` (the owner's cap on GPU memory for local models, 25–95, default 75) and `vramBudgetBytes` (the GPU or unified memory local models may use; `null` when unknown)
  - `systemMemoryGb`, `availableStorageBytes` (free disk space on that host)
  - `ollama`: `installed`, `reachable`, `version`, `models`
  - `engines`: detected local inference engines and their models
  - `updatedAt`: local inventory sample time or the remote desktop's last published snapshot timestamp
- `profiles`: active profile templates (`templateId`, `displayName`, `modelConfigId`, `spawnDeviceIds`, `showThinking`, `avatarReplyLength`, `maxVramGb`, `protected`). `maxVramGb` is an optional per-profile GPU cap; a larger local model runs with some layers in system RAM.
- `modelConfigs`: active shared model configs (`configId`, `name`, `entries`)
- `ollamaResidency`: per-computer `keepModelReady` state
- `ollama`: `installed`, `reachable`, `status`, `version`, `models`, `selectedModel`, `recommendedModel`, `systemMemoryGb`, `availableStorageBytes`
- `hermes`: `installed`, `version`, `status`, `missingSetup`
- `device`: `id`, `displayName`, `platform`, `arch`, `hardware`
- `cloudProviders`: non-secret summaries (`providerId`, `label`)

Present a clear plain-English explanation plus an `assistant-settings-form` block in `mode: "inspect"` populated strictly from the `config read` output (including connected desktop hosts' hardware and free disk):

```assistant-settings-form
{"title":"Current Avatar configuration","subtitle":"Live settings and synced desktop hosts","mode":"inspect","status":{"label":"Ready","tone":"success"},"sections":[{"title":"Profiles and models","fields":[{"key":"avatar_config","label":"Avatar model config","kind":"readonly","value":"Default (default)"},{"key":"active_model","label":"Local Ollama model","kind":"readonly","value":"qwen3.5:4b","tone":"success"},{"key":"keep_model_ready","label":"Keep model ready","kind":"toggle","value":false}]},{"title":"Desktop hosts","fields":[{"key":"host_local","label":"Workstation (this PC)","kind":"readonly","value":"windows/x86_64 · RTX 4090 (24 GB VRAM) · 64 GB RAM · 500 GB free"},{"key":"host_mac","label":"Mac Studio","kind":"readonly","value":"macos/aarch64 · Apple M3 Max · 128 GB unified · 1000 GB free"}]}]}
```

## Step 2: Research engines and fastest fitting quantized models with `@researcher`

When the user asks for model recommendations, upgrades, or to evaluate/download any local LLM engine, delegate research to `@researcher` via `message_agent(target="researcher", ...)`. If you are the researcher, the delegating instructions in this section are addressed to whoever briefed you: do the research yourself, following the output rules below.

### Use structured inventory for every desktop host

Give Research the user's exact goal and any requested target. Have Research read the inventory on its own execution desktop at the start of the task. Use every entry from `hosts`:
- `displayName`, `deviceId`, `local`, `dataSource`, `updatedAt`
- `platform` (OS) and `arch` (CPU architecture)
- `hardware.gpu`, `hardware.vramBytes`, `hardware.ramBytes`, `hardware.memoryKind`, `hardware.osVersion`, `hardware.gpuDriver`
- `vramBudget.maxVramPercent` and `vramBudget.vramBudgetBytes`, plus any profile `maxVramGb`
- `availableStorageBytes` (free disk space)
- `ollama.version`, installed `engines`, and installed `ollama.models`

### Research output rules (for `@researcher`, and for you when you do the research)

These rules hold for the whole run, including after context is compacted. Re-read them before writing the final report.

1. **Hardware facts come only from `avatar config read --hosts`.** Never guess, look up or infer a chip, GPU, memory size or disk from a device name or a retail listing. If a field is missing, write "unknown".
2. **Engine support and fit come from the engine's own official README or docs, opened in this run.** Search snippets and memory are not evidence. State OS, architecture, GPU and driver requirements, and the minimum memory from the page.
3. **Show the memory arithmetic per host.** For each engine and model, give the sum (weights + 64K KV cache + runtime overhead, or the engine's documented minimum) next to that host's `vramBudget.vramBudgetBytes`, disk against `availableStorageBytes`, and RAM against `ramBytes`. For engines that stream weights from the SSD or system RAM (`Strata`, `Edge0`, `llama.cpp` offload), use the engine's **documented minimum** VRAM/RAM and its reserve flag, not the size of the weights, and say what the documentation measured it on. Write every term and the total (for example `weights 17.0 + KV 2.0 + overhead 0.8 = 19.8 GiB`), re-add it before writing, and never reuse another model's figure. A speed or memory placement published for one card is a measurement, not a minimum, and a speed belongs only to the hardware it names.
4. **Verify the exact artifact.** Find tags on the Ollama model's Tags page or quantizations in the publisher's Hugging Face file list. For each Ollama candidate, run `avatar models inspect <ref>` with an explicit tag or quantization. Use `modelBytes` for weights and `downloadBytes` for disk, including projector and other layers. An unavailable artifact is unverified. For llama.cpp or another engine, use the publisher's exact files and their sizes, adding every shard and required projector. Link the source and separately verify model context and tool support. Hermes needs 64K and tools for agent work. A download-only request can still use a compatible artifact that falls short of this requirement.
5. **Copy commands only from the official source, character for character, and always with `https://`.** Never run or recommend a command from a search snippet, and never pipe a plain `http://` or scheme-less URL into a shell.
6. **Never put device names, user names, the owner's name or any other personal data in a web search.** Search only for the hardware model and the software (for example "Apple M4 Max 36GB MLX-LM").
7. **Keep the comparison relevant.** For a broad engine search, evaluate mainstream alternatives where they run on a listed host. For a specific download, focus on the requested engine, model and quantization.
8. **End with a proposal and ask for approval.** The report must say that nothing was downloaded, installed or changed, and that the owner decides.

Avatar's Settings → AI providers catalog can suggest families to investigate. Verify the exact artifact even if its family is curated. Disk size is not a GPU memory measurement. If the engine or model docs don't give a term needed for a fit or speed estimate, label it unknown.

### Evaluating new high-performance local LLM engines

When the user asks about or requests `qwengine` (`satellitedown/qwengine`), `Strata` (`Niko1221/Strata`), `Edge0` (`Edge0-AI/Edge0`), `EdgeLLM` (`NVIDIA/TensorRT-Edge-LLM`), `llama.cpp`, `ik_llama.cpp`, `mlx-lm`, `vLLM`, `sglang`, or any newly released high-performance local engine:

1. Ask `@researcher` to verify **primary sources** (official GitHub repo README, releases, build docs, hardware/OS requirements, license, and real benchmarks) against **every desktop host in `hosts`** for:
   - **OS & CPU architecture support**: Linux-only vs Windows native vs WSL2 vs macOS Apple Silicon (`aarch64`).
   - **GPU architecture & driver/compute capability**: e.g., NVIDIA Blackwell (`sm_120a` + CUDA 13.4+) vs Ada Lovelace (`sm_89` RTX 4090) vs Ampere (`sm_86`) vs Apple Metal.
   - **VRAM / unified RAM / host RAM / free NVMe disk requirements**: checked against each host's exact `vramBytes`, `ramBytes`, `memoryKind`, and `availableStorageBytes`.
   - **OpenAI-compatible HTTP server support**: `/v1/chat/completions`, streaming, reliable tool calling, and `>= 64K` context (`>= 65536` tokens) so Hermes can connect to it cleanly as a local OpenAI-compatible engine/endpoint.
2. Present a clear **per-host compatibility breakdown** before proposing any download or installation:
   - Which host(s) can run which engine natively,
   - Which require WSL2 or building from source,
   - Which are hardware-incompatible — stating exact reasons (e.g., GPU compute capability, CUDA version, OS, VRAM, or free storage).

### Selecting the fastest, best-performing quantized models for each desktop host

Ask `@researcher` to recommend **per-host quantized models** tuned to each desktop host's real GPU/VRAM/RAM/disk and target engine:

- **Never assume 100% of GPU memory.** Every model and quant MUST fit inside that host's `vramBudget.vramBudgetBytes` (default 75% of VRAM or unified memory), together with every other local model that profiles on that host run at the same time. A profile with `maxVramGb` must fit inside that cap to keep full GPU speed.

- **Dedicated NVIDIA GPU (`memoryKind: "dedicated"`)**: prefer **Strata** as Avatar runs it when VRAM is 20 GB or more (24 GB → `Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS`; 32 GB+ → `GSQ-RCO-Q4_K_S`, both 256K). Where Strata cannot run, prefer Hermes **llama.cpp** + Unsloth Dynamic GGUF at ≥128K (24 GB → `Qwen4-35B-A3B-UD-IQ4_XS`; 48 GB+ → `UD-Q4_K_XL`). Keep Engram tensors on CPU and use built-in MTP draft 2. Use Ollama Path A only as a fallback when llama.cpp is unavailable or the user insists. For engines that hold the whole model on the GPU, pick the strongest quant whose weights + target KV cache fit **100% on the GPU within `vramBudgetBytes`** (Unsloth Dynamic `UD-Q4_K_XL` / `UD-IQ4_XS`, `Q4_K_M`, or engine-native FP8 / AWQ / NVFP4 when supported).
- **Apple Silicon unified memory (`memoryKind: "unified"`)**: fit weights + 64K KV cache within `vramBudgetBytes` and **~65–70% of unified RAM**, whichever is lower (GGUF for Ollama or MLX 4-bit/8-bit for `mlx-lm`).
- **MoE / NVMe-streaming engines (`Strata`, `Edge0`, `llama.cpp` MoE)**: the "weights + KV cache must fit" rule does not apply, because the weights are streamed from SSD or system RAM. Use the engine's documented minimum VRAM and RAM (and its VRAM-reserve flag) for the host's OS, check it against `vramBudgetBytes` and `ramBytes`, check free SSD space (`availableStorageBytes`) for the full download, show the sum, and note the measured tok/s with the hardware it was measured on. A default context below 64K (for example 32K) must be raised to 64K or the engine does not qualify.
- **Hard verification requirements for every recommended model**:
  1. Verified Ollama library tag (`[namespace/]name[:tag]`) or Hugging Face GGUF ref (`hf.co/<org>/<repo>:<quant>`) — or verified engine-native artifact ref for an approved non-Ollama engine,
  2. Fits the host's documented memory requirements and has free disk (`availableStorageBytes`, leaving at least 2 GiB after download). Recheck synced capacity on the target before committing to a pull,
  3. Native context `>= 64K` (`num_ctx >= 65536`, required by Hermes),
  4. Reliable OpenAI-compatible tool calling,
  5. Report measured or primary-source benchmarks when available and label unmeasured performance unknown.

## Step 3: Propose changes and get explicit approval first

**Never download model weights, download/compile/install/start a third-party engine, or mutate any config before the user explicitly approves.**

`avatar` enforces this for Avatar config mutations. When you run `models pull`, `config apply`, `config snapshot restore`, `model-configs put|remove`, `profiles put|remove`, `ollama residency set`, or `devices revoke|restore`, it shows the owner an approval card with your exact command and waits for an answer. Approval covers only that command, once, and expires after about two minutes. If it exits with a refusal ("denied" or "did not approve"), nothing changed: relay that to the user and stop; do not retry or look for another way. Read-only commands (`config read`, `models inspect`, `models test`, `snapshot create|list|show`, `* list|get`) need no approval. Target the model config the user approved: the card names every config id, and `default` is shared by every profile.

Before calling `models pull`, `config apply`, `model-configs put/remove`, `profiles put/remove`, `ollama residency set`, OR installing any third-party local LLM engine:

1. Present the proposed settings (or per-host engine/model plan) using an `assistant-settings-form` card (`mode: "form"` or `mode: "inspect"`) with `previousValue` set on every changing field so the diff is unmistakable.
2. Emit a composer-docked `assistant-approval` card:
   - **For Ollama / Hugging Face GGUF model changes**: show the exact model ref, target host, approximate download size and storage impact, target profile/model config, and rollback safety.
   - **For third-party local LLM engines**: show the exact GitHub repo URL, license, target compatible host, disk & hardware fit, and rollback/uninstall steps.
   - Remember that `assistant-approval` only sends a user reply message; wait for that reply before executing anything.

```assistant-settings-form
{"title":"Proposed local model upgrade","subtitle":"Review the before-to-after changes before approving","mode":"inspect","status":{"label":"Pending approval","tone":"warning"},"sections":[{"title":"Default model config","fields":[{"key":"default_model","label":"Local Ollama model","kind":"readonly","value":"qwen3.5:9b","previousValue":"qwen3.5:4b","tone":"warning"},{"key":"keep_ready","label":"Keep model ready","kind":"toggle","value":true,"previousValue":false},{"key":"target_profiles","label":"Affected profiles","kind":"readonly","value":"Avatar (assistant-companion), Researcher, Builder, Orchestrator"}]}]}
```

```assistant-approval
{"title":"Pull qwen3.5:9b and update Default model config?","detail":"Creates a config snapshot, downloads ~6.6 GB from Ollama on Workstation (500 GB free), checks its context window, smoke-tests streaming and tool calling, and switches only if the test passes.","badge":"Self-configuration","summary":[{"label":"Target host","value":"Workstation (windows/x86_64 · RTX 4090 24 GB)"},{"label":"Model ref","value":"qwen3.5:9b","previousValue":"qwen3.5:4b"},{"label":"Download & disk","value":"~6.6 GB download (500 GB free)"},{"label":"Target","value":"Model config 'default' + keep model ready"},{"label":"Rollback","value":"Pre-apply snapshot + automatic health rollback"}],"approveLabel":"Approve & run safely","denyLabel":"Cancel","approveDraft":"Approved: snapshot my config, pull and smoke-test qwen3.5:9b, and apply the update if it passes.","denyDraft":"Cancelled: keep my current model and settings unchanged."}
```

If there are multiple candidate models, engines, or compatible hosts, include 1 to 4 `questions` (`radio` or `check`) in the `assistant-approval` card so the user can pick cleanly in one turn.

## Step 4: Execute safely without bricking Avatar

### Path A: Ollama or Hugging Face GGUF models (`avatar`)

Only after receiving explicit user approval, run these steps in order:

1. **Verify the destination.** On the executing desktop reread `avatar config read --hosts`. Proceed with the CLI only if the approved `deviceId` is the live local entry and the approved engine is Ollama. Use the target device's engine card in Settings → Computer for available remote or llama.cpp downloads. If the target is unavailable there, report the blocker. Never substitute this computer for the approved device. For approved configuration changes, create a named snapshot:
   ```sh
   avatar config snapshot create --label "before-model-upgrade"
   ```
   Save the returned `id` (for example `snap-20261206T180000Z-a1b2c3d4`). Note that `config apply` also creates its own automatic pre-apply snapshot.

2. **Download the approved trusted model (if installing a new model):**
   ```sh
   avatar models pull <ref> --device <deviceId>
   ```
   - Accepts only Ollama library references (`[namespace/]name[:tag]`) or Hugging Face GGUF references (`hf.co/<org>/<repo>[:<quant>]`).
   - Rechecks the public manifest and requires room for the full artifact plus 2 GiB on the Ollama models drive. It then streams `/api/pull` on this computer and checks the context Ollama can serve.
   - Read `readyModel` from the JSON response and check `meetsHermes64k` (`contextNote` explains a `false`, for example an Ollama server whose context length is below 64K). Use `readyModel` in the smoke test and model config.
   - For download-only approval, report the downloaded model, destination and any context warning, then stop here. Testing for a profile switch and applying settings require that additional scope to be approved.

3. **Smoke-test the candidate BEFORE touching any active config:**
   ```sh
   avatar models test <readyModel>
   ```
   Inspect the JSON result carefully:
   - Require `passed: true`, `meetsHermes64k: true`, and `streamingOk: true`. `meetsHermes64k` uses the context Ollama will really run (`effectiveContext`: what Ollama reports for the loaded model, else `num_ctx` capped at the model's `nativeContextLength`), so a model with a short native context or a server with a small context length fails it; `contextNote` says why.
   - Check `toolCallSupported`, `toolCallOk`, and `warnings` (warn clearly or stop if tool calling fails on a model intended for agentic work).
   - Record `ttftMs` (time to first token) and `tokensPerSec`.
   - **If `passed` is `false`, STOP immediately.** Do not touch `modelConfigs`, `profiles`, or `ollamaResidency`. Report the exact `error` and `warnings` to the user and confirm Avatar remains unchanged.

4. **Apply the guarded configuration change:**
   Pipe a JSON payload to `avatar config apply -` with:
   - `label`: short reason for the automatic pre-apply snapshot
   - `testModel`: `<readyModel>` (when switching to a local Ollama model; `config apply` re-checks the candidate before mutating anything)
   - `modelConfigs`: array of full model config objects (`{"configId":"...","name":"...","entries":[...]}` where local entries have `{"kind":"local","deviceId":"<device.id>","engine":"ollama","model":"<readyModel>"}` and cloud entries have `{"kind":"cloud","provider":"...","model":"..."}`)
   - `profiles`: optional array of full profile template objects preserved from `config read` with only the approved fields changed
   - `ollamaResidency`: optional `{"keepModelReady": true | false}`

   Example payload for `avatar config apply -`:
   ```json
   {
     "label": "switch-default-to-qwen3.5-9b",
     "testModel": "qwen3.5:9b",
     "modelConfigs": [
       {
         "configId": "default",
         "name": "Default",
         "entries": [
           {
             "kind": "local",
             "deviceId": "<device.id from config read>",
             "engine": "ollama",
             "model": "qwen3.5:9b"
           }
         ]
       }
     ],
     "ollamaResidency": {
       "keepModelReady": true
     }
   }
   ```

   `config apply` automatically creates a pre-apply snapshot, runs `models test` for `testModel`, authors signed replica events and local residency, verifies read-back and runtime health, and **automatically restores the pre-apply snapshot** if verification fails. Verify `"applied": true` in the response. If `"rolledBack": true`, report the exact error and reassure the user that Avatar was automatically restored to its previous working configuration.

5. **Report verified results and rollback instructions:**
   State clearly what was verified:
   - Active `readyModel`, `numCtx`, `toolCallOk`, measured `ttftMs` and `tokensPerSec`
   - Updated model configs, profiles, and `ollamaResidency`
   - The rollback snapshot ID and exact restore command:
     ```sh
     avatar config snapshot restore <snapshotId>
     ```

### Path B: Approved third-party local LLM engine setup

Only after explicit owner approval via an `assistant-approval` card (showing repo URL, license, target host, disk/hardware fit, and rollback steps):

1. Delegate installation and setup to `@builder` on the verified compatible host (`message_agent(target="builder", ...)`), including a pre-change config snapshot (`avatar config snapshot create --label "before-engine-setup"`).
2. Keep the engine bound to loopback (`127.0.0.1`) with no exposed unauthenticated network port.
3. Smoke-test the local OpenAI-compatible HTTP endpoint BEFORE wiring it into Hermes or any model config:
   - Streaming `/v1/chat/completions` succeeds and returns tokens (record TTFT and tok/s),
   - OpenAI-compatible function/tool calling returns a valid tool call,
   - Context window is configured and verified at `>= 64K` (`>= 65536` tokens).
4. If any smoke test fails, stop without modifying Avatar's active model configs or profiles, report the exact failure, and provide the cleanup/rollback steps. Only wire the endpoint into Hermes/model configs once all checks pass.

## Driving the Avatar window

`avatar ui` reaches the open Avatar window and runs its own code, so the result is the same as the owner using the UI.

- `avatar ui state` (no approval): page, `status`, `hermes`, `setup`, `modelRoute` (`missing` means no entry of the profile's model config can run on this computer), `composer.ready`, the walkthrough step and any notice. Read it before and after a change to verify what the owner sees.
- `avatar ui actions` (no approval): every action and its arguments.
- `avatar ui call <action> [<json>|-]` (needs the owner's approval when you run it):
  - Named actions: `prompt.send {"text"}`, `prompt.cancel`, `conversation.openAssistant`, `workerThread.open {"conversationId"}`, `workspace.snapshot {"conversationId"?, "limit"?}`, `view.open {"view", "section"?}`, `onboarding.complete {"step"?}`, `onboarding.skip`, `onboarding.completeAll`, `onboarding.restart`, `devices.reconnect`.
  - `bridge.<export>` with a JSON array of arguments calls a `tauriBridge` function; `replica.<method>` with a JSON array calls the replication store (profiles, model configs, cloud providers, device runtime state); `invoke.<command>` with an argument object calls a Tauri command the window allows.
- Prefer the dedicated commands above for models, profiles, model configs and residency: they snapshot and verify. Use `ui call` for everything else, then confirm with `ui state`.

## Keeping Avatar's skills current

Avatar installs this skill and its other managed skills into every Hermes profile and upgrades them itself on each start. A copy changed locally at an older version is replaced, and the old text is kept beside it as `SKILL.md.local-<version>-<time>.bak`. A copy changed at the current version, or deleted, is left alone.

- `avatar skills status` (no approval): every managed skill in every profile with its state: `current`, `outdated`, `outdated-local-edit`, `local-edit`, `deleted` or `missing`, plus the installed and bundled versions.
- `avatar skills reset [<skill>]` (needs approval): reinstalls this build's text everywhere, including local edits (kept as a `.bak` first) and deleted copies. Use it when a skill's instructions disagree with what `avatar capabilities` reports.

## Rollback and recovery

- List snapshots: `avatar config snapshot list`
- Inspect a snapshot: `avatar config snapshot show <id>`
- Restore a snapshot (re-authors signed replica events and restores local residency safely): `avatar config snapshot restore <id>`
- Protected items: the `assistant-companion` profile and the `default` model config cannot be removed.
