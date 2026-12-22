# Phase 7 Review — Optional Kimodo + Qwen3-0.6B Novel Motion

Decision date: 2026-12-21 · Milestone: `P7.1` · Tracker: [avatar-living-character.md](avatar-living-character.md).

## 1. Component, License, and Weight Audit

| Component | Repository / Artifact | License | Weight Size | VRAM Footprint | MIT Compatibility / Decision |
| --- | --- | --- | --- | --- | --- |
| **NVIDIA Kimodo Code** | NVIDIA Research (`kimodo`) | Apache-2.0 | Code only | Python 3.10+, PyTorch, CUDA | Compatible with MIT codebase as an external sidecar. |
| **Kimodo SOMA Base Model** | `nvidia/Kimodo-SOMA-RP-v1` (`model.safetensors`, ~282M params) | **NVIDIA Open Model License** | **1.13 GB** | ~17.2 GB w/ Llama-3-8B; **~1.86–2.43 GB** (bf16) or **~0.85 GB** (4-bit) w/ Qwen3-0.6B | **Conditional GO (optional user-installed external model only).** Permits commercial/non-commercial use under NVIDIA Open Model License, but is not MIT and must never be bundled in Avatar's MIT repository or installer. |
| **Kimodo SMPL-X Model** | `nvidia/Kimodo-SMPLX-RP-v1` (`model.safetensors`) | **NVIDIA Internal Scientific R&D Model License** | **1.13 GB** | Same as SOMA | **NO-GO.** Restricted to non-commercial research; excluded from Avatar integration. |
| **Qwen3-0.6B Text Encoder** | `Qwen/Qwen3-0.6B` | **Apache-2.0** | **~1.2 GB** (bf16) / ~400 MB (4-bit) | Included in 1.86–2.43 GB total above | **GO (optional).** Ungated Apache-2.0 replacement for the gated `Meta-Llama-3-8B-Instruct` encoder. |
| **Kimodo Qwen3-0.6B Adapter** | `ubaada/kimodo-qwen-adapter` & `ubaada/kimodo-qwen3-0.6b-adapter` (`adapter.safetensors`) | **Apache-2.0** | **67 MB** | Included in 1.86–2.43 GB total above | **GO (optional).** Cuts text-encoder VRAM by ~85% and removes Meta Llama gating; includes GLB retargeting (`kimodo_glb.py`). |

## 2. Local Requirements & Host Headroom

- **Total optional disk download:** **~2.40 GB** (`1.13 GB` Kimodo-SOMA + `~1.20 GB` Qwen3-0.6B + `67 MB` adapter) plus Python/PyTorch/CUDA (or a quantized `kimodo.cpp` binary).
- **Local host (`BRYANT-PRO`, RTX 4090 24.5 GB VRAM):**
  - Local `llama-server` (`Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS`) uses **~19.8 GB VRAM**, leaving **~4.7 GB free VRAM**.
  - `Kimodo-SOMA-RP-v1` + `Qwen3-0.6B` adapter fits in that ~4.7 GB headroom (`~1.86–2.43 GB` bf16; `~0.85 GB` 4-bit), whereas stock Kimodo with Llama-3-8B (`~17.2 GB`) does **not** fit alongside local inference.
  - On 8–16 GB laptops or CPU-only devices, procedural motion + IK (`0 VRAM`, `0.0022 ms` p95) remains mandatory.
- **Weight download status:** Neither `nvidia/Kimodo-SOMA-RP-v1` nor `ubaada/kimodo-qwen3-0.6b-adapter` is bundled or auto-downloaded by Avatar. Users must explicitly install and accept NVIDIA's Open Model License before running an external loopback worker.

## 3. Go / No-Go Decision

**Decision: CONDITIONAL GO as a strictly optional, loopback-only external motion provider.**

1. **Procedural + IK remains primary and default.** Built-in motions (`motionLibrary.mjs`), arm IK (`pointingPose.ts`), and standing foot planting (`standing.ts`) run at `< 0.01 ms` with zero VRAM and zero network/model dependencies.
2. **Optional SOMA + Qwen3-0.6B path implemented in [novelMotion.ts](../experiments/avatar-feasibility/src/novelMotion.ts):**
   - Strictly **one optional generation job per host** (`createNovelMotionHost` single-flight lease; concurrent requests fail closed with `host_busy` or fall back to procedural).
   - **Loopback-only** provider boundary (`127.0.0.1` / `localhost` / `[::1]`; remote hosts and credentials rejected).
   - **Content-addressed bounded cache** (32 entries, 2 MiB/clip, 16 MiB total) so repeated prompts reuse retargeted clips in `< 1 ms` with zero provider calls.
   - **Immediate cancellation** via `AbortSignal` that frees the host slot and discards late responses.
   - **Automatic offline/failure/timeout fallback** to a canonical built-in procedural action (`BUILTIN_MOTION_NAMES`).
   - **SOMA-to-VRM retargeting + foot planting:** converts 30 Hz Kimodo-SOMA humanoid tracks (`kimodo-soma-v1`) or `.vrma` clips onto VRM normalized bones while preserving desktop placement ownership and engaging `standing.ts` foot planting to eliminate diffusion foot skating.
3. **Explicit No-Go items:** Never bundle weights in the MIT repository (`scripts/check-model-assets.mjs`), never use `Kimodo-SMPLX-RP-v1` (non-commercial license), never depend on gated Llama-3-8B, and never allow > 1 concurrent motion generation job per host.
