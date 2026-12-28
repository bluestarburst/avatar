# Local model choices

## Set it up for me (Qwen ladder)

On **Settings → AI providers**, **Set it up for me** downloads a **Qwen** setup meant
to run next to your other apps on a laptop or PC. The plan comes from
`recommendLocalModel` and `planQwenAutoSetup` in
`packages/core/src/harness-fleet/localModelFamilies.ts`:

| Computer | Model |
|---|---|
| Graphics memory of 48 GB, or 48 GB unified | Qwen4 35B-A3B, 256K window |
| Graphics memory of 20 GB, 32 GB unified, or 12 GB with 32 GB of RAM | Qwen4 35B-A3B, 128K window |
| Graphics memory of 6 GB | Qwen3.5 4B, 128K window |
| No such GPU, 24 GB of RAM or more | Qwen3.5 4B, 128K window |
| No such GPU, 12–24 GB of RAM | Qwen3.5 4B, 64K window |
| Less memory | None; Avatar suggests an online service |

Qwen4 setups also download Qwen3.5 4B, which Dynamic mode falls back to when
other apps need the graphics memory. Without an NVIDIA GPU the engine runs at a
lower process priority, so other apps stay responsive. Qwen3.8 27B and the other
families are there to download by hand. On this computer in the desktop app, **Strata** serves
the primary on a Windows or Linux PC with an NVIDIA GPU of 20 GB or more, and
**Avatar llama.cpp** serves everything else, including the whole plan when
Strata cannot start. Other computers keep Hermes built-in or Ollama. It also enables Dynamic floors on the Default model config.

## Strata (default on NVIDIA PCs)

Avatar downloads a pinned official [Strata](https://github.com/Niko1221/Strata)
package into its own app data and runs it. A Strata you installed yourself is
left alone and still found on `127.0.0.1:8080`. Each prepared model can be
chosen in Model configs, and picking one loads it. Strata and Avatar llama.cpp
take turns on the GPU. Qwen4 needs about 56–67 GB of disk, because Strata keeps
a converted copy of the weights.

Measured on an RTX 4090 (24 GB) with the same `Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS`
weights at 256K, Strata v0.2.40 against Avatar llama.cpp b12969:

| | Strata, 4 slots | Avatar llama.cpp, 2 slots |
|---|---:|---:|
| One reply | 245 tok/s | 70 tok/s |
| Next turn of a 10K conversation, first token | 74–98 ms | 436–644 ms |
| Four profiles at once, new (130K tokens in total) | 25.2 s | 74.5 s |
| Four profiles at once, next turn | 4.7 s, 146 tok/s together | 11.6 s, 60 tok/s together |

Avatar gives Strata 4 GB of RAM to keep each conversation ready, so several
profiles can take turns without rereading their history. Strata may also use up
to 32 GB of disk for this.

A loaded Qwen4 holds about 50 GB of committed memory, including what it has on
the GPU. Unless **Keep the model ready** is on, Strata lets go of it after 30
minutes without a request, and the next reply waits about 20 seconds while the
model loads. Avatar llama.cpp follows the same setting.

To keep memory for other apps, set **Memory to leave free** on the Strata card.
With 25 GB on a 64 GB computer, Strata copies the model into memory only if 25 GB
stays free, and otherwise reads parts of it from disk. It checks when the model
loads, so it does not give memory back if other apps need more later. **Most chats at
once** saves about 2.6 GB for each Qwen4 slot you give up; other chats then wait.
`avatar limits` shows or changes both, and the GPU memory cap, from a terminal.

Muse Glimmer 1.5 30B is fast for one conversation (262–358 tok/s) but keeps no
cache between turns with more than one slot, and concurrent requests fail until
a release has the fix in
[Strata#10917](https://github.com/Niko1221/Strata/pull/10917). Automatic setup does
not pick it. Inkling 2 Mini works but slows to about 10 tok/s per profile with
four at once.

## Add your own

**Add your own** in AI providers connects any OpenAI-compatible
server on this computer or your network (Ollama, LM Studio, vLLM, SGLang,
qwengine, your own llama.cpp). Check reads its models, context window and
vision support, Connect adds it to every Hermes profile, and Test runs a
streamed reply and a tool call through Hermes. Hermes needs a 64K window.

## Avatar llama.cpp (default without an NVIDIA GPU of 20 GB)

Avatar owns a second llama.cpp engine (`avatar-llama`), marked **Default** in AI
providers where it serves the primary model. Launch settings (context window, KV cache,
MTP draft) follow the hardware-tier recommendation from `recommendLocalModel`,
and can be customized and saved per tier under Advanced on its page. An explicit saved
choice is preserved across automatic setup and remounts until the person resets it.
Load and automatic setup overlay those settings onto the curated serve request
(`avatarServeForHardware`).

## Hermes built-in

On desktop hosts that support it, the **Hermes built-in** card (Hermes' managed
llama.cpp runtime) installs the pinned engine, downloads weights with resumable
jobs, and serves on loopback. It remains available for other computers and for
the Advanced receipt-based Auto path under the card:

- **Apply Auto recommendation** picks a preset only when the host's OS, backend, hardware and
  memory match a reviewed receipt in
  [local-inference-qualification/receipts](local-inference-qualification/receipts/).
  It keeps a reserve of at least max(4 GiB, 30% of RAM), requires a 64K
  context window, and admits a model by the peak memory its receipt measured,
  not by its parameter count. A model without a complete measured envelope,
  or whose measured peak can never fit this host, is never picked. Among the
  presets that fit, Auto picks the fastest for the workload, and the panel
  lists the others with their speed and peak memory. When Auto finds no fit,
  the panel says why.
- **Manual** choices list the exact Hermes catalog variants, including ones
  Auto may not pick. If you already chose a model yourself, Auto asks before
  replacing it.
- **Recheck** compares the current binding against free memory and suggests a
  smaller preset when memory gets tight.
- Mobile, web and client-only desktop show the selected paired host's status
  read-only and never install a runtime.

### Reasoning for small local models

Hermes sends its default `medium` reasoning effort to a Hermes built-in
model unless a profile says otherwise. On the measured RTX 4090, Qwen3.5 4B
then spent each 160-token reply on hidden reasoning and showed no text. With
reasoning off, the first words appeared in about 0.1 s.

When Assistant binds a managed model whose qualified receipt names a reasoning
setting, it writes that setting through Hermes' own per-model configuration,
`agent.reasoning_overrides.<model>`, in the profile for the role the receipt
covers. For Qwen3.5 4B that is `none` on the conversation profile
(`assistant-companion`). The worker profile (`default`) keeps Hermes' own setting,
since Qwen's tool and JSON checks only passed with reasoning on. Hermes still
owns what each effort means on the wire.

- An explicit choice is preserved. If the profile already sets a global
  `agent.reasoning_effort` or an override for that model, Assistant leaves it
  alone, and Auto reports `managed_reasoning_profile_mismatch` for a receipt
  that measured a different mode.
- Assistant records only the overrides it wrote, with the value they replaced.
  When it binds a different managed model, it restores that previous value if
  the override is still the one it wrote. A value you changed afterwards stays.
  Because the setting is per model, a cloud or other local model never
  inherits it.
- Auto binds each receipt to its reasoning mode. The Qwen3.5 4B `none` receipt
  covers the conversation workload only, so Auto recommends it for
  conversation on a matching host and reports `workload_workers_unsupported`
  for workers or both.

Bonsai 2.5 27B and Inkling 2 Mini have receipts measured on an RTX 4090, in
[local-inference-qualification/receipts](local-inference-qualification/receipts/).

## Ollama

Assistant's one-click Ollama model picker uses Ollama tags. The default remains
`qwen3.5:0.8b` on every host. Larger models are downloaded only when selected.
The desktop picker also lists models already installed in Ollama, so a custom
Ollama tag can be selected without adding it to the curated catalog.

The curated Ollama tags come from the shared family map
(`packages/core/src/harness-fleet/localModelFamilies.ts`): Qwen4 35B-A3B,
Qwen3.8 27B, Qwen3.6 35B-A3B, Ternary Bonsai 2.5 27B, Inkling 2 Mini, Gemma 4
12B and E4B, Nemotron 3.5 Bolt E4B, Qwen3.5 4B and Qwen3.5 0.8B. The memory
figures in the picker are conservative selection guides, not guaranteed peak
usage: context length and inference backend also consume memory.
Qwen3.8 27B is a dense model. Qwen3.6 35B-A3B is about 3B active parameters,
but its Ollama download is about 23 GB of quantized weights. Active parameters
do not imply 3 GB of RAM use.
The 0.8B default saves memory but may miss tool calls on agent tasks. Select
a larger model explicitly when reliable computer use matters.

For Assistant-managed Ollama profiles at the standard loopback port, Hermes'
auxiliary vision default is also `qwen3.5:0.8b`, with thinking disabled for image
descriptions. This lets a text-only chat model receive capture descriptions
through Hermes' existing vision routing. It does not change the chat selection
or download weights; the standard setup model must already be installed.
Explicit `auxiliary.vision` settings, edited YAML profiles and external model
servers remain authoritative. A verified color-description request establishes
the local vision route, not reliable computer input or task execution.

The curated picker omits older Qwen 27B and 35B variants, the much larger
Qwen3.5 122B-A10B, DeepSeek-R1 8B and 32B distills, GLM-4.7-Flash, and
Gemma 4 31B. Newer choices cover their practical memory tiers or agent use
cases. This does not delete local weights: installed
Ollama tags continue to appear in the picker, including any of these models
already on the host.

## Nemotron 3.5 Bolt E4B 4GB

The picker includes NVIDIA's text-only Q4_K_M checkpoint through Ollama:

```sh
ollama pull hf.co/nvidia/NVIDIA-Nemotron-3.5-Bolt-E4B-4GB:Q4_K_M
```

This is the exact command in [NVIDIA's model card](https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Bolt-E4B-4GB),
with 64K context. Use this explicit checkpoint; the unqualified
`nemotron-3.5-bolt` Ollama tag selects a different, much larger variant.
The download tested here is 6.18 GB. “4GB” is part of the model's name and
[NVIDIA's target workload](https://research.nvidia.com/labs/nemotron/Nemotron-3.5-Bolt-E4B-4GB/),
not a promise of 4 GB total host memory. The picker uses a conservative
16 GB system-memory tier; context and runtime overhead add to the weights.

This is a manual option, not a qualified default for autonomous tasks.

## Bonsai 2 27B

Bonsai 2's compact PTQ1_0 and PQ2_0 weights require PrismML's llama.cpp
fork. Stock Ollama cannot run them. Assistant therefore shows Bonsai 2 only
when an explicitly configured local llama.cpp server reports it as available;
it never tries to pull the compact model through Ollama.

Follow [PrismML's Bonsai demo](https://github.com/PrismML-Eng/Bonsai-demo) to
install the tested runtime and weights. On macOS or Linux, its basic flow is:

```sh
git clone https://github.com/PrismML-Eng/Bonsai-demo.git
cd Bonsai-demo
./setup.sh
BONSAI_CTX=65536 ./scripts/start_llama_server.sh --alias bonsai2:27b
```

Then launch the **desktop Assistant process** with these non-Vite environment
variables (or set them in its local process configuration):

```sh
HERMES_INFERENCE_PROVIDER=llamacpp
HERMES_BASE_URL=http://127.0.0.1:8080/v1
HERMES_MODEL=bonsai2:27b
```

Assistant checks the loopback server's `/v1/models` response before marking
the model ready. The same alias must appear there. Hermes uses its existing
OpenAI-compatible adapter; Assistant does not run a separate model loop. The
server should stay bound to `127.0.0.1`, since clients reach Hermes on the
host through Assistant's protected device connection.

The compressed language weights are roughly 5.95 GB (PTQ1_0) or 7.21 GB
(PQ2_0), with more memory needed for context and runtime overhead. The default
demo chooses a format for the machine. PrismML's
[model card](https://huggingface.co/prism-ml/Ternary-Bonsai-2-27B-gguf)
documents the formats, and its
[known issues](https://huggingface.co/prism-ml/Ternary-Bonsai-2-27B-gguf/blob/main/KNOWN_ISSUES.md)
describe the current runtime requirements.
