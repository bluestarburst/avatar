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
| 4. Awareness | [Window observation](../experiments/avatar-feasibility/native/tauri-plugin-assistant-avatar-overlay/src/window_layout.rs#L160) | Select **Notice this window’s movement for 1 minute**. The native selection expires, is checked on start and never follows focus into another application. The character receives event categories only. Reactions have an eight-second cooldown. Stop watching from the same menu. |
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
- Windows created a private hidden test window, moved it through the real positioning function and restored its bounds. Native consent, verification and cancellation paths were exercised separately. No user application was moved. A live human confirmation, mixed-DPI hardware, extended human ratings of personality and simultaneous LLM/GPU contention remain unverified.
