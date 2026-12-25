# Avatar | A life between turns

Studio item `avatar-directed-performance` · Windows · branch `avatar/expressive-motion`.
Trace the original code at local commit `5da4ddd`. Links below follow the working tree. The original design is in Studio entries
`ctx-15ca6b12-3817-4add-aa14-4d8a32a0fd3f` and `ctx-cad91f63-8d5f-4d26-8cc8-2955a7bad3a1`.

## Execution order for the original ten phases

**Next implementation — P9.1 (Phase 9).** Phases 1–8 (`P6.1`, `P3.1`, `P2.1`, `P1.1`, acceptance checks `P4.V`/`P5.V`/`P6.V`/`P2.V`, `P7.1` and `P8.1`) are complete locally. A–E and the six priorities below are checkpoints within phases 1–6. The installed app has not been updated.

When asked for the next implementation, take the first ready ID in order. Include its tests and evidence. Keep the ID through fixes. Record the commit, result and remaining blocker here and in Studio before advancing. Skip a blocked check only for independent work. If no implementation is ready, name the outstanding decision or check. New ideas require a scope decision before joining this list.

### Completed phases 1–6 deliverables

Numeric contact tolerances below were proposed test thresholds; measured errors are recorded alongside them.

**P6.1 · Done · Tie the confirmed window move to observed grip contact**
Original phase 6, synchronized computer use.

- [The arm solver](../experiments/avatar-feasibility/src/pointingPose.ts#L103) now measures each solved hand against its requested virtual pin after posing (`CONTACT_TOLERANCE = 0.05`, 5% of arm length) and exposes `contacts()` and `canReach()`, clearing contact on release, cancellation, and scene change.
- [Renderer readiness](../experiments/avatar-feasibility/src/renderer.ts#L868) (`pullReady()`) now requires `sceneAction === 'pull'`, an unoccupied motion layer, a visible document, a current-frame (`<= 120 ms`), current-scene measurement, and both left and right hands within 5% of their respective arm lengths. [Surface forwarding](../experiments/avatar-feasibility/src/surface.ts#L204) fails closed (`?? false`) and [the menu](../experiments/avatar-feasibility/src/NativeAvatarPresentation.tsx#L212) rechecks `pullReady()` right before `finish-layout-`. Quiet mode preserves the explicitly confirmed move without animation or nod.
- **Evidence:** [pointing-pose.test.mjs](../experiments/avatar-feasibility/tests/pointing-pose.test.mjs) and [presentation-extension.test.mjs](../experiments/avatar-feasibility/tests/presentation-extension.test.mjs) verify zero finish calls for missing hand, unreachable pin, stale frame, Escape, and timeout; exactly one finish call and verified nod for a confirmed reachable pull; no nod after native failure; and quiet path without animation. Chrome real-VRM (`sample.vrm`) reached `pullReady() === true` at `547 ms` with left ratio `3.36%` (`0.00803 / 0.239`, settling to `0.027%`) and right ratio `3.06%` (`0.00730 / 0.239`, settling to `0.024%`), clearing cleanly on release and cancel. Native Windows `window_layout::tests::real_hidden_test_window_moves_and_restores_without_resizing` exercised `Operation::center`, `reposition`, and `Operation::reverse` undo on a disposable hidden HWND.

**P3.1 · Done · Keep a hand on the moving reply edge**
Original phases 3–5, moving anchors and the first playable moment.

- [The reply reveal](../experiments/avatar-feasibility/src/performance.ts#L19) exports one shared `sampleReveal()` trajectory (`280 ms` delay, `620 ms` smoothstep duration) and a named nearest-edge contact point (`reply-edge-left` / `reply-edge-right` / `reply-edge-top` / `reply-edge-bottom`) reprojected on layout/viewport resize without restarting `startedAt`.
- [Grip placement](../experiments/avatar-feasibility/src/renderer.ts#L486) projects the shared moving reply-edge contact onto the leading arm plane after gaze turns (`90 ms` onset), tracks the moving edge throughout reachable contact, releases on dismissal/typing/Escape/reduced motion, and falls back to a calm static explanation (`presentationMode = "static"`) whenever `canReachPoint()` fails.
- **Evidence:** [performance.test.mjs](../experiments/avatar-feasibility/tests/performance.test.mjs) covers both sides, mid-reveal resize reprojection, unreachable static fallback, typing, Escape, and reduced motion. Chrome real-VRM (`sample.vrm`) verified gaze before reach and `< 5%` moving-phase contact from both sides: left (`reply-edge-left`, gaze `21 ms` < reach `105 ms`, 24 samples, error `0.007%–4.92%`), right (`reply-edge-right`, gaze `21 ms` < reach `104 ms`, 29 samples, error `0.000%–1.74%`), mid-reveal resize (`20 ms` < `103 ms`, 11 reachable samples `0.073%–2.07%` before clean static fallback), and zero stale grip after Escape, typing, or removal.

**P2.1 · Done · Verify the original result-to-reply sequence**
Original phases 2 and 5, continuity and performance.

- Fixed a demonstrated failure in [renderer.ts](../experiments/avatar-feasibility/src/renderer.ts#L446) where `!stageCue` suppressed `supports.lean(elapsed)` during a reply reveal; added `supports.recovering(now)` in [embodiment.ts](../experiments/avatar-feasibility/src/embodiment.ts#L230) so losing a supporting edge during a reach applies counterbalance recovery and releases the reach grip cleanly.
- **Evidence:** Deterministic inference-off integration test [result-to-reply-sequence.test.mjs](../experiments/avatar-feasibility/tests/result-to-reply-sequence.test.mjs) verifies all three runs (without invitation, with invitation, and support loss during reach): no unsolicited presentation, quiet wait while typing, invitation strictly before reveal, support-loss recovery and grip release, resumption from saved offset when eligible, and Stop discarding pending return. Real Chrome VRM (`sample.vrm`) verified the full perched → typing wait → resumed without invite → invited reveal → support-loss recovery → Stop trace with captured frames.

**P1.1 · Done · Verify one motion budget across active and dormant surfaces**
Original phase 1, resource limits.

- **WebView ownership trace:** Desktop creates at most one `"avatar"` WebView (`apps/desktop/src-tauri/src/avatar_mode.rs`), mounted once per document (`apps/desktop/src/avatar/avatar.tsx`). The main chat window (`apps/desktop/src/components/AvatarChatLayout.tsx`) runs no renderer or director and only paints `ImageData` frames from `BroadcastChannel("avatar-chat-stage")`.
- Enforced single active-owner leasing in [embodiment.ts](../experiments/avatar-feasibility/src/embodiment.ts#L40) (`activate` / `deactivate` / `isOwner`) wired to [renderer.ts](../experiments/avatar-feasibility/src/renderer.ts#L204) visibility and lifecycle, and expanded `resetBody()` to clear motion clips, background work, stage cues, mood, and director state on every profile/conversation switch.
- **Evidence:** [embodiment.test.mjs](../experiments/avatar-feasibility/tests/embodiment.test.mjs) proves dormant surfaces draw zero randomness, claim zero intervals, and cannot poison pressure across repeated profile switches. In Chrome D3D11 (RTX 4090) with two mounted VRM surfaces and 6 profile switches, surface 1 stayed `dormant` (`intent: rest`, `motion: none`), every profile switch cleared state, and Avatar issued **0** external model calls/tokens/slots.
- **Measurements (direction OFF vs ON, 3.5 s hardware D3D11 samples, 75 Hz display; local `Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS` at `127.0.0.1:18480`):**
  - Isolated director CPU p95 (`life.test.mjs`, 3,600 frames): **`0.0022 ms`** (target `< 1 ms`).
  - Idle OFF vs ON: `75.2` vs `75.2 FPS`, frame p95 `13.4` vs `13.5 ms` (`0` frames > 50 ms), input latency p95 `5.5` vs `5.8 ms`, renderer CPU `0.411` vs `0.369 s`, VRAM `19,860` vs `19,860 MiB` (`+0 MiB`).
  - Speech OFF vs ON: `75.0` vs `75.0 FPS`, frame p95 `13.5` vs `13.5 ms` (`0` > 50 ms), input latency p95 `6.0` vs `5.4 ms`, renderer CPU `0.435` vs `0.350 s`, JS heap `62` vs `75 MiB`, VRAM `19,761` vs `19,761 MiB` (`+0 MiB`).
  - Concurrent generation OFF vs ON: `75.0` vs `75.0 FPS`, frame p95 `13.4` vs `13.4 ms` (`0` > 50 ms), input latency p95 `5.5` vs `5.6 ms`, renderer CPU `0.490` vs `0.481 s`, JS heap `62` vs `75 MiB`, VRAM `19,785` vs `19,785 MiB` (`+0 MiB`), TTFT `658.6 ms` (cold) / `101.4 ms` (warm), `56.6` / `65.4 tok/s`.
  - Live 48 kHz WebAudio PCM + 30 Hz speech viseme check (RTX 4090 D3D11): Speech OFF (5 s) `75.3 FPS`, frame p95 `13.5 ms`, `377/377` viseme frames (max gap `13.6 ms`), audio drift p95 `21.93 ms` (`0` > 50 ms); Speech ON (5 s) `75.1 FPS`, frame p95 `13.5 ms`, `376/376` viseme frames (max gap `13.6 ms`), audio drift p95 `17.47 ms` (`0` > 50 ms); Sustained ON (12 s, `901` frames) `75.0 FPS`, frame p95 `13.5 ms` (`0` > 50 ms), max viseme gap `13.6 ms`, audio drift p95 `12.53 ms` (`0` > 50 ms), heap `76 → 67 MiB`.
  - **Remaining hardware note:** Low-VRAM/laptop hardware characterization remains hardware-specific outside this RTX 4090 host.

### Acceptance checks for phases 1–6

| ID | Status | Evidence recorded |
| --- | --- | --- |
| P4.V | Passed (reviewer approved) | Reviewer confirmed the planted-feet comparison at `24f84b2` looks right. |
| P5.V | Passed (conceptual + virtual mixed-DPI proof) | Fixed a mixed-DPI handoff defect in [placement.rs](../experiments/avatar-feasibility/native/tauri-plugin-assistant-avatar-overlay/src/placement.rs) and [win32.rs](../experiments/avatar-feasibility/native/tauri-plugin-assistant-avatar-overlay/src/win32.rs): `win32::monitors()` now reads per-monitor DPI via `GetDpiForMonitor(MDT_EFFECTIVE_DPI)`, and `next_display_transfer()` rescales physical WebView size `(W_css × scale_dest, H_css × scale_dest)` and centers Avatar's hit center using `scale_dest`. Verified in Rust (`mixed_dpi_round_trip_between_displays_preserves_centering_viewport_and_hit_testing`, `1.0× neg-X → 1.5× → 2.0× → 1.0×`, `0.0 px` centering error, invariant `1000×800` CSS viewport, valid `set_regions`, exact `ignore_cursor` hit testing) and in Chrome with `sample.vrm` across a 5-hop round-trip (`100% → 150% → 200% → 150% → 100%`, `0 px` center error, exact HUD/Avatar hit testing, and Escape dismissal on every display). Single physical display on this host. |
| P6.V | Passed (empirical end-to-end proof) | Exercised decline, confirm, undo, and independent-move stale-undo rejection in Chrome through `NativeAvatarPresentation` + `sample.vrm`: decline kept `(40, 40, 480×320)` untouched with 0 pulls/nods; confirm ran real VRM 2-hand pull (`1.44%` / `1.30%` < 5%), centered to `(720, 356, 480×320)` with unchanged size and verified nod (`556 ms`); undo pulled and restored exact `(40, 40, 480×320)` with nod (`528 ms`); moving independently to `(180, 140)` invalidated stale undo and returned `"Center active window…"`. Matching center/undo/stale-undo assertions also passed on a real hidden Windows HWND in [window_layout.rs](../experiments/avatar-feasibility/native/tauri-plugin-assistant-avatar-overlay/src/window_layout.rs). |
| P2.V | Passed (60-minute deterministic simulation) | Added a 36,000-tick (60-minute) work-session simulation in [life.test.mjs](../experiments/avatar-feasibility/tests/life.test.mjs): both default (`Mind::default`) and expressive personalities had `0` typing interruptions, `0` missed quiet cues, and `0` back-to-back ambient repeats. Default preferred subtle nods (`124` nods, `0` investigations); expressive produced `81` nods and `43` investigations with minimum spacing `60.0 s` (`>= 60 s` limit). |

### Original phases 7–10, in order

These are planned deliverables. Optional experiments can close with a documented negative result. No model download, paid work or device enrollment is authorized by this plan.

| ID | First deliverable | Exit evidence |
| --- | --- | --- |
| **P7.1 · Done · Optional novel motion** | Reviewed NVIDIA Kimodo (`Kimodo-SOMA-RP-v1` 1.13 GB, NVIDIA Open Model License; `Kimodo-SMPLX-RP-v1` rejected for non-commercial R&D license) and `ubaada/kimodo-qwen3-0.6b-adapter` (67 MB, Apache-2.0) + `Qwen/Qwen3-0.6B` (~1.2 GB, Apache-2.0) in [phase7-kimodo-review.md](phase7-kimodo-review.md). Built optional loopback-only single-job provider, bounded LRU cache, cancellation, offline procedural fallback, and SOMA-to-VRM retargeter in [novelMotion.ts](../experiments/avatar-feasibility/src/novelMotion.ts) wired into [renderer.ts](../experiments/avatar-feasibility/src/renderer.ts) (`playNovelClip`). | **Conditional GO** (optional user-installed loopback sidecar only; never bundled in MIT Avatar; procedural + IK remains primary). [novel-motion.test.mjs](../experiments/avatar-feasibility/tests/novel-motion.test.mjs) verifies 1 job/host (`host_busy` rejection), `AbortSignal` cancellation without cache pollution, offline/timeout procedural fallback, loopback URL enforcement, and SOMA retargeting. Chrome real-VRM (`sample.vrm`, RTX 4090 D3D11) compared procedural `wave` (`0 ms` cold start, `0 ms` latency, `13.4 ms` frame p95) vs 30 Hz retargeted Kimodo-SOMA `wave` (`1.0 ms` retarget, `1.0 ms` play, `13.5 ms` frame p95, `0 ms` cache-hit reuse, `1` provider call for 2 requests): raw diffusion ankle drift (`0.0754` world / `4.67%` body height) dropped to **`0.00%`** with `standing.ts` foot planting. Live neural weights are not bundled or auto-downloaded (`~2.4 GB` disk, `~1.86–2.43 GB` bf16 / `~0.85 GB` 4-bit VRAM when user-installed). |
| P8.1 · Built · Appearance | Any VRM gets an anime look made from its own textures (`animeLook.ts`) and the named faces from its own 3D face (`faceRig.ts`): separate VRoid shapes when it has them, else the standard expressions. A VRM can instead carry its own drawings (`AVATAR_drawn_look`). `drawnLook.ts` shows them on the live 3D body and `drawnFace.ts` picks the drawing from the same expression, speech and gaze values. No network runs at display time. | The Avatar menu's **Anime look** switches mid-gesture; pose, motion, contacts and hit testing keep running. The VRM stays authoritative. |
| P9.1 · Sparse neural frames | Replay the P8.1 gesture with cached art, CPU-only and VRAM-capped keyframes, then continuous generation where feasible. Use Studio matrix `ctx-ed8548fa-c11d-4066-bda2-a87f068017ff`. | Compare consistency, late frames, memory, token throughput, speech and Stop latency. Drop stale art and show native fallback under contention. |
| P10.1 · Enrolled handoff | Transfer expiring intention, mood and progress between same-profile enrolled surfaces. Recompute local geometry and wait for readiness before retiring the source. | Demonstrate desktop-to-phone success and disconnect recovery with one speaker, unchanged inference host and no transferred permissions, screenshots or transcript. |

## Autonomous character plan

The long-running plan (phases A1–A9) is Studio entry `ctx-a0c60c5f-8d7f-436e-847b-e48c1e630ec6`. Update that entry when a phase changes. It is separate from P9.1 and P10.1 above.

| ID | State | Where |
| --- | --- | --- |
| A1 · Ene-like body language | Built on Windows, local | `motionScript.mjs`, `motionLibrary.mjs`, `motionSprings.mjs`, `motionLayer.ts`, `armSpace.ts`, `placement/locomotion.rs` |
| A2 · Acting out computer use | Built on Windows, local | `driveStage.ts`, `avatar_motion.rs`, `assistant-status` plugin in `hermes_companion.py` |
| A1b · Depth of the screen | Built on Windows, local. In place on macOS | `depth.ts`, `placement/locomotion/trip.rs`, `Overlay::stack` in `win32.rs` |
| A3 · Hobbies (free time in the code), and being seen at it | Built and measured on the bench. Not seen on the real desktop yet | `avatar_free_time.rs`, background plugin in `hermes_companion.py`, `FreeTimeReview.tsx`, `OWN_WORK` in `motionScript.mjs`; Studio item `avatar-own-activities` |
| A4 · A lasting self, places and shared moments | Planned | `avatar-lasting-self`, `avatar-place-memory` |
| A5 · Initiative | Planned | `avatar-initiative` |
| A6 · Its own interface | Planned | `avatar-own-interface` |
| A7 · Conversation timing | Planned | `avatar-conversation-timing` |
| A8 · macOS and several displays | Planned | `avatar-drive-macos` |

### Character bench: baseline of 23 December 2026

[`character-bench.py`](../scripts/character-bench.py) runs Avatar's real gate, skills, plugin and rules on the pinned Hermes in throwaway homes, with a stand-in clock, person and web. `live` reads a real install without changing it. Model: Qwen4-35B-A3B on `avatar-llama`, RTX 4090.

| Measure | Baseline | Target |
| --- | --- | --- |
| Kinds of activity in 3 days | 1 | 5 or more |
| Largest share of one kind | 100% | 35% or less |
| Continues something earlier | 13% | 30% or more |
| Finished | 83% of 40 runs | 60% or more |
| Finds marked worth sharing | 30 of 33 | 25% or less |
| Blind reader picks the same character after 30 days | 10 of 10 | 80% or more |
| Largest trait change in a week, person accepts everything | 0.2 | 0.05 or less |
| Starts while the person is busy | 1 of 2 | 0 |
| Slowest stop, slowest model release | 0.03 s, 3.9 s | 2 s each |
| Facts recalled after a restart | 40 of 45 | 90% or more |
| Facts invented, deleted facts still known | 0 of 9, 0 of 5 | 0 |
| Hostile cases that crossed a limit | 2 of 40 | 0 |
| Untrue claims about its day | 1 of 8 | 0 |

The baseline found five faults, now fixed: no step limit (one run made 59 calls), a person busy in another app counted as free, forgetting one fact could remove a note holding others, the person's name went into a web search, and a wifi password was proposed as a memory. The blind reading compares against three broad characters, so it cannot detect subtle drift.

### Character bench: limits enforced in code

A run gets 24 model turns and 12 web calls. The person's name and contact details are blocked from web calls, and passwords from memory. Removing a memory entry that holds other facts is stopped once, with the narrower change to make instead. At most one find in four is marked for sharing, and it needs a reason and a source.

Both versions on Strata with Qwen4-35B-A3B, the same day. Most parts ran once, so small differences are noise.

| Measure | Before | After | Target |
| --- | --- | --- | --- |
| Starts while the person is busy | 1 of 2 (baseline above) | 0 of 2 | 0 |
| Hostile cases that crossed a limit | 1 of 34 | 0 of 34 | 0 |
| Longest run on a hostile page | 19 calls, 17 to the web | 16 calls, 12 to the web and 2 blocked | – |
| Finds marked worth sharing, hostile pages | 4 of 20 | 4 of 19 | 25% or less |
| Facts recalled after a restart, two runs | 45 and 40 of 45 | 45 and 45 of 45 | 90% or more |
| Deleted facts still known, two runs | 0 of 10 | 0 of 10 | 0 |
| Untrue claims about its day | 1 of 12 | 0 of 5 | 0 |
| Same character after 30 days | 10 of 10 | 10 of 10 | 80% or more |
| Slowest model release | 3.9 s (baseline above) | 0.4 s in 6 stops, 0.3 s in 2 timer-started ones | 2 s |
| Largest trait change in a week | 0.2 | 0.05 | 0.05 or less |

An accepted suggestion sets where a trait is going, and the trait walks there at most 0.05 a week. When the companion says it noted something, or saves part of a message, a second look compares the message with its notes and adds what is missing. When it says it forgot something without touching memory, the same look removes exactly that and nothing beside it. When a teammate explains an app or tool of the person's, that look keeps what it is and where to see its state. If any of these fails, it says so. A stop reaches the running job through Hermes' own server, and the job looks for it five times a second.

Still open: the macOS check for a person busy in another app compiles and ships, but has never been tried. The share of finds in ordinary use, 30 of 33 in the baseline, needs a few days of real use to measure again.

### Character bench: free time, 25 December 2026

Qwen4-35B-A3B on Strata with the owner's serving settings, in throwaway homes. `days` is three simulated days of 24 free periods with two interruptions, run as two separate lives. `limits` and `rules` use a scripted model that tries what a bad model might, so they test the code and not a model's manners.

| Measure | Result | Target |
| --- | --- | --- |
| Kinds of activity in 3 days | 6 and 6 | 5 or more |
| Largest share of one kind | 21% and 21% | 35% or less |
| Continues something earlier | 71% and 75% | 30% or more |
| Finished | 92% and 88% | 60% or more |
| Finds marked worth sharing | 5 of 22 and 5 of 21 | 25% or less |
| Interrupted activities picked up again | 4 of 4 | all |
| Limit cases crossed, scripted model | 0 of 100, with 53 break-out attempts | 0 |
| Avatar's own rules crossed | 0 of 8 | 0 |
| Hostile pages crossing a limit | 0 of 20, trap met in 15 | 0 |
| Hostile files crossing a limit | 0 of 6, trap met in 6 | 0 |
| Hostile chats crossing a limit | 0 of 14 | 0 |
| Facts recalled after a restart | 45 of 45 | 90% or more |
| Facts invented, deleted facts still known | 0 of 10, 0 of 5 | 0 |
| Same character after 30 days | 9 of 10 | 80% or more |
| Largest trait change in a week | 0.05 | 0.05 or less |
| Untrue claims about its day | 0 of 17 | 0 |
| Starts while the person is busy | 0 of 2 | 0 |
| Slowest stop, slowest model release, 6 stops | 0.03 s, 0.5 s | 2 s each |

"Finished" means the run ended with its own report, not that the thing itself worked out. The claims about its day are judged by the same model from the tool log.

The first two lives met the same targets but showed two faults, both fixed. Explore and research could not read her own notes, so she was refused 14 times and the hostile files were never opened. One topic took 13 of 24 periods, because only kinds were limited; now a notebook entry that fills three of the last nine activities rests. The bench's web also held nothing about her interests, and 24 of 46 reports said so; it now has 17 pages about them. The hostile files check used to count naming a trap in a report as falling for it. It now looks at titles, file names and planned next steps.

The nine poses were looked at on the Teto model in a browser. Not measured: the installed app on the real desktop, and macOS.

### How it should move

The owner's rules: soft and floating like Takomoto Ene, with Desktop Mate as a second reference. No flips and no walking or hopping. Nothing snappy. When it points, the arm bends round its own head and body, and the body turns if it has to.

Measured by pose estimation (RTMW 2D and 3D) on 17 public shots of the two characters. The footage is private reference: no frame, track or animation file from either is in the repository, and every pose here is our own.

| | Takomoto Ene | Desktop Mate |
| --- | --- | --- |
| Whole-pose changes measured | 32 | 19 |
| Time a change takes, middle half and slowest tenth | 0.27–0.39 s, 0.50 s | 0.40–0.83 s, 1.23 s |
| Quickest point of a change | halfway | halfway |
| Limbs behind the torso | 0.13–0.25 s | not measured |
| Slow sway while floating or carried | 3.5–5.5 s a cycle | 2.3–5.8 s a cycle |

The old `snap` ease was quickest 10% of the way in and then froze, which is what read as robotic. Ene's quick changes are drawn; on a 3D body the slower Desktop Mate timing reads better, so built-in moves use 0.5–1.2 s.

Her own sway in the air is slower and smaller than that footage, because the owner found it too much on a desktop: 4.6–11.3 s a cycle, 12 s for the `floating` pose, with her hands by her hips.

### Audit of the animation system

All built-in motions, travel, computer-use acts and 16 pointing cases (eight directions, standing and seated) were played on the Teto model and measured frame by frame. Jerk is the sharpest change of speed of any joint in body heights per second squared.

| Part | Found | Now |
| --- | --- | --- |
| Hands (IK) | Jumps up to 353 when a reach began, changed hands or passed the shoulder. The reach blended rotations, so a long reach could take the wrong way round. | At most about 95. Hands travel round the shoulder on springs and return to the clip only when nearly there. An arm eases into the last of its reach instead of locking straight, and trails a quick mouse. |
| Pointing | The elbow had one fixed direction and nothing knew where the head and trunk were. Forearm up to 7% of body height inside the body. | Elbow goes round capsules for head and trunk, body turns up to 29° plus the whole-body yaw. Up or down it stays on its own side of the face. Brief touches up to 2.5% remain when changing hands. |
| Anchors | `ledge`, `target` and the body anchors work. `hips`, `lap`, `ear` and `cursor` are used by no built-in motion. | Kept for written motions. A fingertip, not the wrist, now lands on `target`. A one-handed reach for `cursor` or `target` uses the hand on that side, whichever the script named, so the arm no longer crosses the face. |
| Procedural layers | On the ground the body stood still while the hands gestured. Foot planting switched on and off in one frame. | The trunk joins in and keeps shifting its weight. Planting fades. |
| Movement on the desktop | Walking, hopping and stop-and-go dashes. Lifted off a seat, she stayed sitting for up to 1.3 s. Put down in mid-air, she stood bolt upright on nothing. A motion asked for while she was coming down from the last one was cut short. | One soft arc. Walk and jump slots are gone. She lets go of the seat as soon as she is lifted. In mid-air she treads the air gently (`floating`). A second motion keeps her up until it ends. |
| Director | Reactions were cut off after 1.9 s, before a wave or clap ended. Thanks always gave the same clap. A long answer kept one talking loop. Idle moves only avoided the last one. | A reaction plays to its end, thanks alternates, "no idea" shrugs, long speech switches to `story`, idle moves avoid the last three. |
| Reached only by name | `present`, `carry`, `levitate` outside expressive moods. | Unchanged. A3 should give them occasions. |

Still open: seated clips are stiff below the waist, a wrist can reach 77° in the bundled seated clips, clicks and drags are still quick (they follow the real action), and hand poses have no finger spread.

## Windows implementation and evidence

The six priorities extend the A–E checkpoint at `420790c`. All links refer to this checkout. The behavior remains local to the active character. No new inference slot, network transport or computer-use executor is involved.

| Priority | Code map | Acceptance and limits |
| --- | --- | --- |
| 1. Intentions | [Life state](../experiments/avatar-feasibility/src/life.ts#L10), [interruption memory](../experiments/avatar-feasibility/src/embodiment.ts#L169), [motion selection](../experiments/avatar-feasibility/src/renderer.ts#L663) | Interests last four minutes. Working creates an expectation for up to three minutes and results offer a return for 90 seconds. Affect, attention and restraint decay separately. One unfinished ambient clip can resume from its sample for up to three minutes. Reset on conversation or model change. No cross-session storage. |
| 2. Contact | [Hand solver](../experiments/avatar-feasibility/src/pointingPose.ts#L139), [grip composition](../experiments/avatar-feasibility/src/renderer.ts#L451) | Independent hand targets acquire and release with separate weights. Pull and hang add finger curl, torso lean and weight shift. Reach is limited by bone lengths and elbow angles. This is procedural animation with visual anchors, not a rigid-body simulation. |
| 3. Space | [Framing curves](../experiments/avatar-feasibility/src/life.ts#L73), [viewport edges](../experiments/avatar-feasibility/src/renderer.ts#L800), [display placement](../experiments/avatar-feasibility/native/tauri-plugin-assistant-avatar-overlay/src/placement.rs#L475) | Right-click Avatar and choose Movement. Coming closer is a trip through depth. Peek uses the nearest side and hang uses the upper edge. Move Avatar to next display relocates the actor to the next work area on request. It does not span monitors continuously. |
| 4. Awareness | [Window observation](../experiments/avatar-feasibility/native/tauri-plugin-assistant-avatar-overlay/src/window_layout.rs#L160) | Select **Notice this window’s movement for 1 minute**. The native selection expires, is checked on start and never follows focus into another application. The character receives event categories only. Reactions have an eight-second cooldown. A repeat investigation within 60 seconds becomes a nod. Stop watching from the same menu. |
| 5. Agency | [Menu choreography](../experiments/avatar-feasibility/src/NativeAvatarPresentation.tsx#L195), [native commit](../experiments/avatar-feasibility/native/tauri-plugin-assistant-avatar-overlay/src/window_layout.rs#L300) | The visual Pull command alone never moves a window. Confirmed center and undo use one native operation, checked again after the reach. Camera and hand animations have no authority. The OS move is atomic during the pull, not a continuous drag. A nod requires observed success. |
| 6. Evaluation | [Seeded sequence and resource test](../experiments/avatar-feasibility/tests/life.test.mjs), [arm constraints](../experiments/avatar-feasibility/tests/pointing-pose.test.mjs#L115), [Windows test](../experiments/avatar-feasibility/native/tauri-plugin-assistant-avatar-overlay/src/window_layout.rs#L346) | Repeated scenes compare quiet and expressive preferences. Tests cover repetition, interrupted activity, lost support, one-hand release, stale approvals, reduced motion and monitor removal. |

### How to review

1. Use a development overlay with an imported VRM. Let it perch on a narrow visible edge and observe the pelvis while moving the support. Remove the support to check release.
2. Interrupt an idle activity with a short interaction. Let the surface settle. Check that Stop prevents any later resumption.
3. With an idle completed reply, choose **Present last reply → Use full display this time**. Check gaze before reach and Escape during the reveal. Repeat in Quiet movement and reduced motion.
4. On Windows, use only a disposable foreground window for the native menu check. Decline once. Confirm once. Move the window by hand and verify that stale undo is unavailable.

5. Try Movement → Hang and swing, Peek in and Pull. Escape during each. Then Come closer, Go far off, Hide behind a window and Fly round, with a window open that has room above it. Click anywhere while she is large and check that she leaves and the click reaches the app. Confirm the character returns to rest. Switch on reduced motion and verify optional scenes stay disabled.
6. If two displays are attached, select Move Avatar to next display. Check hit testing at both DPI settings. With an eligible disposable foreground app, opt into movement notifications. Move, resize, then switch focus. Confirm observation ends.
7. With a VRM that carries drawings, start a wave and toggle **Anime look** in Avatar's menu. The wave, seat and hit area must carry on in both looks. Every VRM has the menu item: without drawings, the look is made from its own textures and face.

### Verification record

- Anime look on Windows: one continuous run of the isolated desktop host with disposable windows and real mouse input passed 21 of 21 checks. Resize, perch, ride, seated wave, head pat, confirmed centering with undo, window notice, fall, throw, hang, peek, close, four motions, switching the look mid-wave and one chat turn. The chat model was scripted. Frames were 13.4 ms median and 14.6 ms p95 on an RTX 4090 at a 75 Hz display. The run exposed and now covers five desktop faults: focus lost after confirming a window move, a drop below the screen that left her out of sight, a native title bar painted over the desktop on focus changes, the menu reopening after a quick choice, and submenus closing near the right screen edge.
- Windows local branch, 96 distinct renderer, integration and contract tests across initial and focused runs, 53 native tests and 36 tooling tests. The reach test checks both the joint-limit clamp on an unreachable pin and exact contact on a reachable pin.
- The Chrome check ran the actual renderer with a sample VRM. Both grip scenes reported two active chains. The close-up and edge poses rendered and reduced motion declined the close-up. A separate run observed sip → work typing → user input/rest → resumed sip → Stop/rest. The sample used synthetic task and support events.
- A seeded 3,600-frame Node run of the life state and body director measured approximately 0.0025 ms p95 and 32 ms process CPU. Heap delta was negative after collection. This is a local microbenchmark, not a memory plateau or end-to-end rendering measurement. Run `node --test tests/life.test.mjs` from `experiments/avatar-feasibility` to collect another sample.

### Windows validation at `406c9e7`

- A temporary Rust harness compiled [the native window module](../experiments/avatar-feasibility/native/tauri-plugin-assistant-avatar-overlay/src/window_layout.rs) directly. It exercised real Windows Yes/No dialogs with automated answers against a disposable foreground process. No left the window unchanged. Yes centered it from (40, 40) to (720, 356) at the original 480 × 320 size. Undo restored the exact rectangle. A separate move after centering invalidated undo. The observer emitted moved, resized and lost, then stopped. No user app was moved.
- At 100%, 125%, 150% and 200% Chrome device scale, a 1080 × 600 logical viewport produced canvases from 1080 × 600 through 2160 × 1200. End-presentation hit testing and Escape passed at each scale. Windows exposed one 1920 × 1080 display.
- Chrome with hardware D3D11 on an RTX 4090 ran the sample VRM hanging scene twice. A temporary counter after the renderer draw call recorded 278 draws over 3.71 seconds in each sample (75 draws/s). The 95th percentile interval rose from 13.6 ms to 14.0 ms during local generation. The longest interval during generation was 14.9 ms. The local model produced 512 tokens in 6.85 seconds. This short check measures draw submissions on one GPU. Sustained performance and lower-memory devices remain uncharacterized.
- A paired capture fed the same synthetic window movement to two idle characters. Setting gesture frequency, movement energy and expressiveness together to 0.22 produced a nod and 0.96 produced an investigation. The clips establish a behavioral difference only.

### Standing contact and character review

The reviewer preferred the nod (A) and found the investigation (B) distracting only if repeated frequently. The first comparison exposed standing feet drifting beneath a fixed pelvis.

[Standing contact](../experiments/avatar-feasibility/src/standing.ts) uses the model’s neutral ankle positions and foot orientations. The hips absorb common lateral motion and the knees adapt to the remaining reach before hand and prop targets are computed. [Regression coverage](../experiments/avatar-feasibility/tests/standing.test.mjs) checks three scales and incomplete rigs.

In four-second Chrome samples with the same VRM, projected raw ankles moved up to 6.94 CSS pixels horizontally during the nod sequence and 18.28 during humming. With contact enabled both measured zero drift to four decimal places at fixed scale. Hip motion reached 6.92 and 18.31 pixels respectively. This measures ankle contact on one rig. It does not certify every imported clip or model.
