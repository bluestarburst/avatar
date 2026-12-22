# Avatar | A life between turns

Studio item `avatar-directed-performance` · Windows · branch `avatar/expressive-motion`.
Trace the original code at local commit `5da4ddd`. Links below follow the working tree. The original design is in Studio entries
`ctx-15ca6b12-3817-4add-aa14-4d8a32a0fd3f` and `ctx-cad91f63-8d5f-4d26-8cc8-2955a7bad3a1`.

## Implementation sequence and acceptance

1. A · Continuity (phase 2). [Renderer activity selection](../experiments/avatar-feasibility/src/renderer.ts#L592-L632) currently drops idle play on interruption. Save one unfinished local activity and its playback offset. Resume after a short quiet beat. Forget it on stop, profile change, drag, expiry or dismissal. No transcript, model or new timer per profile.
2. B · Spatial contact (phase 3). [Anchor tracking](../experiments/avatar-feasibility/src/embodiment.ts#L14-L36) and [window attachment](../experiments/avatar-feasibility/native/tauri-plugin-assistant-avatar-overlay/src/placement.rs#L626) provide the geometry. Keep one normalized contact along a moving edge. Reject invalid geometry and recover from support loss.
3. C · Body coordination (phases 3–4). [Pose composition](../experiments/avatar-feasibility/src/renderer.ts#L340-L413) and [motion playback](../experiments/avatar-feasibility/src/motionLayer.ts#L74-L105) own the limbs. Let gaze lead the reach, release props before pointing and settle after lost contact. Stop and reduced motion override all optional layers.
4. D · Stage (phase 5). [Presentation placement](../experiments/avatar-feasibility/src/performance.ts#L336-L441) and [scale](../experiments/avatar-feasibility/src/renderer.ts#L551) share a moving visual target. Draw the explanation out from the actor on a user-invited wide presentation. Fit to available space without changing the person's wheel preference. Keep the calm version still.
5. E · Authorized interaction (phase 6). [Native confirmation](../experiments/avatar-feasibility/native/tauri-plugin-assistant-avatar-overlay/src/window_layout.rs#L155-L225) verifies window position. Return a minimal observed result for the local menu. Acknowledge only verified success, never refusal or a stale response. No new model-accessible operation.

## Review

Exercise an interrupted activity, a moving target, target loss, quiet mode, stale confirmation and a successful result. Run targeted tests, frontend build and Chrome VRM checks. No real third-party windows or accounts in tests. Track remaining work explicitly below.

## Progress on the Windows branch

These checkpoints describe local behavior. Studio tracks the larger feature separately from release status.

| Milestone | Implemented and checked | Remaining acceptance work |
| --- | --- | --- |
| A | [Activity memory](../experiments/avatar-feasibility/src/embodiment.ts#L169) saves one ambient clip for 45 seconds. Local composer input holds initiative for 1.8 seconds. [Tests](../experiments/avatar-feasibility/tests/embodiment.test.mjs#L86) cover expiry, reset, timing and one-shot resumption. | Compare contrasting personalities across repeat interruptions. Longer intentions and social context remain open. |
| B | [Support tracker](../experiments/avatar-feasibility/src/embodiment.ts#L213) reacts to lateral displacement and loss using geometry alone. The existing fractional ledge anchor stays local. | Verify live multi-monitor DPI changes and occlusion. Window grips and collision planning remain open. |
| C | [Motion layer](../experiments/avatar-feasibility/src/motionLayer.ts#L74) fades props before a pointing reach. [Renderer](../experiments/avatar-feasibility/src/renderer.ts#L105) sequences gaze, arm and torso with the visual reveal. | Independent left/right hand reservations, a sustained grasp and a physical two-hand pull remain open. |
| D | [Scale solver](../experiments/avatar-feasibility/src/embodiment.ts#L192) limits wide growth and adapts to narrow seats. [Reveal](../experiments/avatar-feasibility/src/performance.ts#L388) moves the drawing and text together. | Validate more rigs and extreme displays. No cross-display travel or camera cut to a face close-up yet. |
| E | [Local menu](../experiments/avatar-feasibility/src/NativeAvatarPresentation.tsx#L170) accepts a verified boolean from Windows. [Integration test](../experiments/avatar-feasibility/tests/presentation-extension.test.mjs#L271) checks approval and refusal feedback. | Exercise native center, manual intervention and conditional undo in a disposable window. No added rights to manipulate applications or bypass Hermes approvals. |

### How to review

1. Use a development overlay with an imported VRM. Let it perch on a narrow visible edge and observe the pelvis while moving the support. Remove the support to check release.
2. Interrupt an idle activity with a short interaction. Let the surface settle. Check that Stop prevents any later resumption.
3. With an idle completed reply, choose **Present last reply → Use full display this time**. Check gaze before reach and Escape during the reveal. Repeat in Quiet movement and reduced motion.
4. On Windows, use only a disposable foreground window for the native menu check. Decline once. Confirm once. Move the window by hand and verify that stale undo is unavailable.

The Chrome check used a sample VRM, synthetic support geometry and a test acknowledgment. It did not move a real third-party window. No release, install, model inference or hosted interaction is required for the automated checks.

### Evidence

- 91 distinct frontend, motion and contract tests passed across the main and focused runs, including stale acknowledgment and interruption during reveal.
- 50 locked offline Rust overlay tests and 36 repository tooling tests passed. Type checking and desktop frontend build passed.
- Chrome observed a wide presentation at 1.241 times baseline and a 150 px support at 0.724 times baseline, with reported seat Y stable at 288.12 px. These readings are from one sample, not universal performance targets.
- During simulated composer activity the renderer reported zero autonomous movement and a resting intent. A test success signal produced the nod. No native walking goal came from the presentation.
