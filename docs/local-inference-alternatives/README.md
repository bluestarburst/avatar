# Strata v0.2.40 Multi-Model & Concurrent Hermes Qualification

Physical receipts recorded on 2026-12-23 using
[`scripts/strata-qualification-suite.py`](../../scripts/strata-qualification-suite.py)
on Windows 11, NVIDIA GeForce RTX 4090 (24 GiB VRAM, driver 621.47), i9-13900K,
64 GiB RAM, with Hermes **1.0.0** (`b8aa998b`).

- **Strata release:** `v0.2.40` (`strata-control` 0.1.92)
- **Engines tested:** `strata-q4-lite` (`strata.exe` 0.1.89, CUDA 13),
  `strata-inkling` (`strata-inkling.exe` 0.1.83, CUDA 13),
  `strata-glimmer` (`strata-glimmer.exe` 0.1.91, CUDA 13)
- **Baseline:** Avatar bundled `llama-server` (`b12969`, CUDA 13.5, `-np 2 --kv-unified`)
  on the exact same `Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS` weights.

## Verdict

- **Qwen4-35B-A3B (`GSQ-RCO-IQ3_XXS`, `strata.exe` 0.1.89, `--batch 4`, 256K ctx, MTP, Vision): QUALIFIED.**
  Delivers **245–349 tok/s** single-stream decode (**3.5×** faster than Avatar
  `llama.cpp` b12969), **145.7 tok/s** aggregate output across 4 concurrent
  varying-context profiles totaling 130K tokens (**2.45×** faster than baseline),
  **99.8–99.95%** KV cache reuse across active multi-turn profile conversations
  (74–98 ms warm TTFT), and **100% pass** on Hermes 1.0.0 chat, `read_file`
  tool readback, and concurrent Companion + Builder sessions.
- **Inkling 2 Mini (`IQ4_NL`, `strata-inkling` 0.1.83, `--parallel 4`, 128K ctx): EXPERIMENTAL / PARTIAL.**
  Passes single-stream (104–111 tok/s), multi-turn conversation cache (99.9%),
  and Hermes 1.0.0 chat/tool/concurrent checks. However, its heavy KV cache
  saturates PCIe (~12.8 GB/s RX) under 109K total concurrent tokens across 4
  profiles, dropping concurrent decode to ~10 tok/s per stream and stalling
  Director bursts for 62 s on 24 GiB VRAM.
- **Meta Muse-Glimmer 1.5 30B (`GSQ-RCO-IQ3_XXS`, `strata-glimmer` 0.1.91, 256K ctx, DFlash-2, Vision): QUALIFIED (SINGLE-PROFILE `--parallel 1`) / EXPERIMENTAL (MULTI-PROFILE `--parallel 4`).**
  - **Root causes found & fixed locally:**
    1. *Fixed in `strata-control` (`serve/server.py`):* `give_way()` and `ask()` sent `BYIELD <slot>` to `strata-glimmer.exe`, which does not implement `BYIELD` — dropping 2/4 concurrent requests, leaking `slot 1 busy`, and corrupting subsequent Hermes runs. Upstream has the same fix open as [Strata#10917](https://github.com/Niko1221/Strata/pull/10917) (issue #10851); Avatar does not carry a patch. Guarding `BYIELD` on `muse_engine` restores **100% pass** on Hermes 1.0.0 (`chat`, `read_file`, concurrent Companion + Builder) and **100% completion** on 4-profile concurrent runs.
    2. *Fixed in config (`glimmer-iq3xxs.json` / `glimmer-iq3xxs-p1.json`):* Meta's `chat_template.jinja` defaults to `reasoning_effort: xhigh` (strength 512), consuming short budgets on thinking; setting `"reasoning_effort": "low"` restores fast visible text while still letting Hermes/clients override per request. On `--parallel 4`, switching `--kv q8_0` → `--kv q4_1` frees 2.94 GiB VRAM headroom so `iq_repack` enables 82/113 R4 Tensor Core shadow matrices.
    3. *Remaining upstream binary limit (`strata-glimmer.exe` 0.1.91):* Whenever `--parallel > 1` (`paged_pages > 0`), `strata-glimmer.exe` disables persistent KV prefix caching after `BDONE` (and on solo `GEN`), drops `cond_loop`, and shrinks `swa_ring` to 2304. Only `--parallel 1` enables full `iq_repack 113/113`, `cond_loop`, 4,078 tok/s prefill, and **99.8–99.9% multi-turn KV reuse** (109–125 ms TTFT @ 10.7K, **261.8 tok/s** decode, **1.62 s** Hermes tool turn, **342–358 tok/s** on Hermes turns). Because `--parallel 1` cannot keep 4 different profiles' KV resident simultaneously (48.1 s warm round vs Qwen4 `p=4`'s 4.73 s), **Qwen4-35B-A3B remains the recommended multi-profile concurrent Strata model** until `strata-glimmer` adds persistent per-slot KV caching.

## Side-by-Side Results (RTX 4090 24 GiB)

| Configuration | Served Ctx / Slots | Warm Short Decode | 10.4K–10.8K Fresh Decode (First Delta) | Multi-Turn Append Reuse (T2/T3) | 4-Profile Cold Concurrent (58K / 46K / 22K / 3×2.7K) | 4-Profile Warm Follow-up Concurrent | Hermes 1.0.0 (Chat / Tool / Concurrent) | Receipt |
|---|---:|---:|---:|---:|---:|---:|---|---|
| **Strata v0.2.40 · Qwen4-35B-A3B** (`GSQ-RCO-IQ3_XXS`, MTP) | 256K / 4 | **245.0 tok/s** | **237.5 tok/s** (1.80 s) | **99.8%** (74–98 ms, 293/238 tok/s) | **25.2 s wall, 33.8 agg tok/s** (Director bursts 0.68–3.7 s) | **4.73 s wall, 145.7 agg tok/s** (99.9% cached, 53–94 tok/s/slot) | **PASS** (2.2 s / 2.8 s / 9.1 s) | [`windows-rtx4090-strata-0.2.40-qwen4-gsq-rco-iq3xxs-p4-256k.json`](windows-rtx4090-strata-0.2.40-qwen4-gsq-rco-iq3xxs-p4-256k.json) |
| **Avatar llama.cpp b12969 · Qwen4-35B-A3B** (`GSQ-RCO-IQ3_XXS`, MTP) | 256K / 2 | 69.8 tok/s | 70.7 tok/s (4.94 s) | **98.9–99.6%** (436–644 ms, 56–62 tok/s) | 74.5 s wall, 11.6 agg tok/s (Director queued 55.1 s) | 11.57 s wall, 59.8 agg tok/s (99.8% cached, 36–50 tok/s/slot) | **PASS** (5.0 s / 4.1 s / 14.6 s) | [`windows-rtx4090-baseline-avatar-llama-b12969-qwen4-iq3xxs.json`](windows-rtx4090-baseline-avatar-llama-b12969-qwen4-iq3xxs.json) |
| **Strata v0.2.40 · Muse-Glimmer 1.5 30B** (`p=1`, `q8_0`, DFlash-2, low default) | 256K / 1 | 134.0 tok/s (47 ms TTFT) | 130.4 tok/s (2.59 s) | **99.8–99.9%** (109–125 ms, **261.8 / 165.9 tok/s**) | 41.1 s wall, 19.2 agg tok/s (68–70 tok/s/slot, Director 719 ms) | 48.1 s wall, 9.5 agg tok/s (0% cross-profile cache) | **PASS** (2.66 s / **1.62 s** / 12.0 s) | [`windows-rtx4090-strata-0.2.40-glimmer-1.5-30b-gsq-rco-iq3xxs-p1-256k.json`](windows-rtx4090-strata-0.2.40-glimmer-1.5-30b-gsq-rco-iq3xxs-p1-256k.json) |
| **Strata v0.2.40 · Muse-Glimmer 1.5 30B** (`p=4`, `q4_1`, patched `BYIELD`) | 256K / 4 | 139.4 tok/s | 97.9 tok/s (4.30 s) | 0% (engine `p>1` disables persistent KV cache) | 60.0 s wall, 13.9 agg tok/s (18–19 tok/s/slot) | 77.3 s wall, 6.1 agg tok/s (0% cached, 0 errors) | **PASS** (3.02 s / 4.83 s / 15.1 s) | [`windows-rtx4090-strata-0.2.40-glimmer-1.5-30b-gsq-rco-iq3xxs-p4-256k.json`](windows-rtx4090-strata-0.2.40-glimmer-1.5-30b-gsq-rco-iq3xxs-p4-256k.json) |
| **Strata v0.2.40 · Inkling 2 Mini** (`IQ4_NL`, 0.1.83) | 128K / 4 | 110.7 tok/s | 103.7 tok/s (6.89 s) | **99.9%** (102–144 ms, 80–85 tok/s) | 254.5 s wall, 3.36 agg tok/s (Director 62 s) | 22.3 s wall, 23.3 agg tok/s (99.9% cached, 9–11 tok/s/slot) | **PASS** (4.5 s / 6.6 s / 17.2 s) | [`windows-rtx4090-strata-0.2.40-inkling2-mini-iq4nl-p4-128k.json`](windows-rtx4090-strata-0.2.40-inkling2-mini-iq4nl-p4-128k.json) |

## Notes on Shared-Prefix vs Multi-Turn Conversation Caching

Qwen4-35B-A3B uses hybrid Gated DeltaNet (GDN) recurrent layers across 75% of
its depth. On Strata `0.1.89`, conversation KV/state checkpoints are saved at
turn boundaries (`slot_cache=1` + `conversation_cache`):

- **Active multi-turn Hermes conversations** (including 4 concurrent profiles
  holding 58K, 46K, 22K, and 2.8K tokens simultaneously) hit **99.8–99.95%**
  KV cache reuse with **74–98 ms** single-stream TTFT and **145.7 tok/s**
  aggregate warm throughput.
- **Brand-new sessions with a different user message after an identical 10.4K
  system prompt** (`reusedLong` / `reusedLong2`) show `0` cached tokens on
  Strata, but prefill at **6,500–8,200 tok/s**, completing prompt + 160 output
  tokens in **2.17–2.58 s** total wall time — still faster than Avatar
  `llama.cpp` b12969's **2.70–2.83 s** even with 99.7% cache hit.

## Earlier Receipt

- Strata `v0.2.27` Inkling 2 Mini single-slot receipt:
  [`windows-rtx4090-strata-0.2.27-inkling2-iq4nl.json`](windows-rtx4090-strata-0.2.27-inkling2-iq4nl.json).
