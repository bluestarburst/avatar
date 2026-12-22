# Avatar | A life between turns

Studio item `avatar-directed-performance` · Windows · branch `avatar/expressive-motion`.
Trace the original code at local commit `5da4ddd`. Links below follow the working tree. The original design is in Studio entries
`ctx-15ca6b12-3817-4add-aa14-4d8a32a0fd3f` and `ctx-cad91f63-8d5f-4d26-8cc8-2955a7bad3a1`.

## Windows implementation and evidence

The six priorities extend the A–E checkpoint at `420790c`. All links refer to this checkout. The behavior remains local to the active character. No new inference slot, network transport or computer-use executor is involved.

| Priority | Code map | Acceptance and limits |
| --- | --- | --- |
| 1. Intentions | [Life state](../experiments/avatar-feasibility/src/life.ts#L10), [interruption memory](../experiments/avatar-feasibility/src/embodiment.ts#L169), [motion selection](../experiments/avatar-feasibility/src/renderer.ts#L663) | Interests last four minutes. Working creates an expectation for up to three minutes and results offer a return for 90 seconds. Affect, attention and restraint decay separately. One unfinished ambient clip can resume from its sample for up to three minutes. Reset on conversation or model change. No cross-session storage. |
| 2. Contact | [Hand solver](../experiments/avatar-feasibility/src/pointingPose.ts#L139), [grip composition](../experiments/avatar-feasibility/src/renderer.ts#L451) | Independent hand targets acquire and release with separate weights. Pull and hang add finger curl, torso lean and weight shift. Reach is limited by bone lengths and elbow angles. This is procedural animation with visual anchors, not a rigid-body simulation. |
| 3. Space | [Framing curves](../experiments/avatar-feasibility/src/life.ts#L73), [viewport edges](../experiments/avatar-feasibility/src/renderer.ts#L800), [display placement](../experiments/avatar-feasibility/native/tauri-plugin-assistant-avatar-overlay/src/placement.rs#L475) | Right-click Avatar and choose Movement. Close-up reaches 2.65× camera zoom. Peek uses the nearest side and hang uses the upper edge. Move Avatar to next display relocates the actor to the next work area on request. It does not span monitors continuously. |
| 4. Awareness | [Window observation](../experiments/avatar-feasibility/native/tauri-plugin-assistant-avatar-overlay/src/window_layout.rs#L160) | Select **Notice this window’s movement for 1 minute**. The native selection expires, is checked on start and never follows focus into another application. The character receives event categories only. Reactions have an eight-second cooldown. A repeat investigation within 60 seconds becomes a nod. Stop watching from the same menu. |
| 5. Agency | [Menu choreography](../experiments/avatar-feasibility/src/NativeAvatarPresentation.tsx#L195), [native commit](../experiments/avatar-feasibility/native/tauri-plugin-assistant-avatar-overlay/src/window_layout.rs#L300) | The visual Pull command alone never moves a window. Confirmed center and undo use one native operation, checked again after the reach. Camera and hand animations have no authority. The OS move is atomic during the pull, not a continuous drag. A nod requires observed success. |
| 6. Evaluation | [Seeded sequence and resource test](../experiments/avatar-feasibility/tests/life.test.mjs), [arm constraints](../experiments/avatar-feasibility/tests/pointing-pose.test.mjs#L115), [Windows test](../experiments/avatar-feasibility/native/tauri-plugin-assistant-avatar-overlay/src/window_layout.rs#L346) | Repeated scenes compare quiet and expressive preferences. Tests cover repetition, interrupted activity, lost support, one-hand release, stale approvals, reduced motion and monitor removal. |

### How to review

1. Use a development overlay with an imported VRM. Let it perch on a narrow visible edge and observe the pelvis while moving the support. Remove the support to check release.
2. Interrupt an idle activity with a short interaction. Let the surface settle. Check that Stop prevents any later resumption.
3. With an idle completed reply, choose **Present last reply → Use full display this time**. Check gaze before reach and Escape during the reveal. Repeat in Quiet movement and reduced motion.
4. On Windows, use only a disposable foreground window for the native menu check. Decline once. Confirm once. Move the window by hand and verify that stale undo is unavailable.

5. Try Movement → Hang and swing, Peek in, Come closer and Pull. Escape during each. Confirm the character returns to rest. Switch on reduced motion and verify optional scenes stay disabled.
6. If two displays are attached, select Move Avatar to next display. Check hit testing at both DPI settings. With an eligible disposable foreground app, opt into movement notifications. Move, resize, then switch focus. Confirm observation ends.

### Verification record

- Windows local branch, 96 distinct renderer, integration and contract tests across initial and focused runs, 53 native tests and 36 tooling tests. The reach test checks both the joint-limit clamp on an unreachable pin and exact contact on a reachable pin.
- The Chrome check ran the actual renderer with a sample VRM. Both grip scenes reported two active chains. The close-up and edge poses rendered and reduced motion declined the close-up. A separate run observed sip → work typing → user input/rest → resumed sip → Stop/rest. The sample used synthetic task and support events.
- A seeded 3,600-frame Node run of the life state and body director measured approximately 0.0025 ms p95 and 32 ms process CPU. Heap delta was negative after collection. This is a local microbenchmark, not a memory plateau or end-to-end rendering measurement. Run `node --test tests/life.test.mjs` from `experiments/avatar-feasibility` to collect another sample.

### Windows validation at `406c9e7`

- A temporary Rust harness compiled [the native window module](../experiments/avatar-feasibility/native/tauri-plugin-assistant-avatar-overlay/src/window_layout.rs) directly. It exercised real Windows Yes/No dialogs with automated answers against a disposable foreground process. No left the window unchanged. Yes centered it from (40, 40) to (720, 356) at the original 480 × 320 size. Undo restored the exact rectangle. A separate move after centering invalidated undo. The observer emitted moved, resized and lost, then stopped. No user app was moved.
- At 100%, 125%, 150% and 200% Chrome device scale, a 1080 × 600 logical viewport produced canvases from 1080 × 600 through 2160 × 1200. End-presentation hit testing and Escape passed at each scale. Windows exposed one 1920 × 1080 display.
- Chrome with hardware D3D11 on an RTX 4090 ran the sample VRM hanging scene twice. A temporary counter after the renderer draw call recorded 278 draws over 3.71 seconds in each sample (75 draws/s). The 95th percentile interval rose from 13.6 ms to 14.0 ms during local generation. The longest interval during generation was 14.9 ms. The local model produced 512 tokens in 6.85 seconds. This short check measures draw submissions on one GPU. Sustained performance and lower-memory devices remain uncharacterized.
- A paired capture fed the same synthetic window movement to two idle characters. Setting gesture frequency, movement energy and expressiveness together to 0.22 produced a nod and 0.96 produced an investigation. The clips establish a behavioral difference only.

Remaining acceptance requires a second physical display at a different scale for handoff, a person using the live Avatar menu through the gesture and confirmation sequence, and human ratings of naturalness, repetition and distraction during ordinary work.

### Standing contact and character review

The reviewer preferred the nod (A) and found the investigation (B) distracting only if repeated frequently. The first comparison exposed standing feet drifting beneath a fixed pelvis.

[Standing contact](../experiments/avatar-feasibility/src/standing.ts) uses the model’s neutral ankle positions and foot orientations. The hips absorb common lateral motion and the knees adapt to the remaining reach before hand and prop targets are computed. [Regression coverage](../experiments/avatar-feasibility/tests/standing.test.mjs) checks three scales and incomplete rigs.

In four-second Chrome samples with the same VRM, projected raw ankles moved up to 6.94 CSS pixels horizontally during the nod sequence and 18.28 during humming. With contact enabled both measured zero drift to four decimal places at fixed scale. Hip motion reached 6.92 and 18.31 pixels respectively. This measures ankle contact on one rig. It does not certify every imported clip or model.
