# Avatar feasibility source

This isolated experiment is a presentation module for the shared Assistant controller. It imports `AssistantPresentation` types from the core owner's additive `@assistant/core/presentation` export. It creates no agent, model harness, transport, session, approval policy or persistent store. Baseline entrypoints and product behavior are untouched.

`src/surface.ts` mounts the swappable renderer onto an existing shared facade. `src/main.ts` is explicitly a visual fixture, with no connected agent. Fixture submission fails visibly. Its status selector previews only canonical v1 phases. `src/AvatarPresentation.tsx` is the same-tree React adapter. `src/desktopExtension.tsx` injects upstream `mountDesktopApp` at core commit `91b89520d53bed60599397ed90b5dd98c4e2232f`, invokes it exactly once, and forwards its already initialized facade. This seam is source/test-qualified; no live native host was launched. The extension build keeps React external and all styles scoped. Include its emitted CSS and resolve the shell’s single React instance. It never bootstraps a second host.

`src/renderer.ts` uses pinned Three.js 0.180.0 and three-vrm 3.5.5 to load self-contained local VRM files up to 32 MiB. The user-supplied Mixamo thinking motion is bundled as the default thinking/working animation; local tray selections override it. Other fallback motions use original authored keyframes. No avatar model is bundled. Models never leave the window and cannot fetch external resource URLs. Model replacement/disposal fences late loads, disposes replaced GPU resources, and pauses rendering while hidden. Reduced motion suppresses continuous bobbing, breathing, waving and blinking.

## Checks

Dependencies are isolated here in `package-lock.json`; installation disables lifecycle scripts. The experiment is outside the root pnpm package glob, so it does not alter baseline build selection or its lockfile.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test # includes extension build and lifecycle tests
npm run check
npm run build
```

Until the shared core change is integrated, select the core owner's reviewed source explicitly:

```sh
ASSISTANT_CORE_SOURCE_ROOT=/absolute/reviewed/assistant/worktree npm run check
```

The check prints the source commit. This override is development evidence only; shipping must consume one reviewed commit tuple with the core export committed. No floating branch, runtime pull, source copying, or silent sibling selection is allowed. The product packaging decision (separate repository with pinned upstream submodule) remains with the coordinator.

## Derivative native composition and remaining acceptance

In a shell with separate host-chat and avatar windows, configure the host
`main` window with `visible: false` and the avatar window with `visible: true`.
The hidden host WebView still owns the shared runtime and conversation. Set
`backgroundThrottling: "disabled"` on that host window so macOS 14 and later
keep its initialization and conversation handling active while hidden.
The shared native composition respects initial main-window visibility on
activation and second launch; `Open Assistant` in the avatar tray or right-click
menu explicitly shows and focuses the chat. Closing chat hides it while the
avatar and host continue running. The ordinary desktop shell keeps its visible
main-window default.

`native/derivative-shell` owns the derivative binary/config and invokes the shared core-owned native composition once with identity `app.openrtc.assistant.avatar` and Fabric ports7347/7348. Its build script includes the canonical core command manifest. `derivative/bootstrap.tsx` reuses the shared desktop entry once; no duplicated agent/controller/auth code. These source entrypoints require core commit `8e1e7dde113c7a9b7ccdf7b6949717319911010d` integrated before derivative compilation.

The original overlay plugin now registers four main-WebView-only commands, links an owned Swift NSPanel controller, temporarily reparents the existing contentView, and restores ownership on teardown. TypeScript leases serialize remounts and keep manual positioning functional for unavailable/denied native integration. No AX tracking is implemented or requested. See [the exact boundary and acceptance limitations](native/INTEGRATION.md).

Native plugin archive/link/unit tests passed3/3 in35.79seconds after correcting a Swift6 actor-pointer diagnostic from the first stopped build. Frontend12tests and strict typecheck pass. Full derivative binary/frontend build and actual native launch/focus/Spaces behavior remain unqualified. Tests use synthetic denial and fake handles, not actual macOS permission changes or window launches.

Local browser QA loaded the CC0 VRoid HairSample_Female model, verified relaxed pose and approval preview without console warnings/errors, and visibly rejected fixture submission. The model remains outside source and is excluded from both builds; no Mate assets were used. Only the inspected approval screenshot was saved to ChatGPT Library after specific user approval; the model was not uploaded. Provenance and local screenshot remain in the task workspace’s `qa` directory.

Acceptance must cover repeated/self-contained/malformed models, reduced motion, click-through gaps, keyboard focus, region updates and dragging across displays, view restore, fullscreen Spaces, canonical approval/cancellation, authenticated phone/desktop/renderer convergence and reconnect without duplicate execution. Shared multi-client checks belong to the core owner. No signing, release, distribution or credential migration is included.

## Native semantic-target contract

Run `python3 experiments/avatar-feasibility/scripts/test-native-guidance-target.py`
from the repository root on macOS with existing accessibility permission. It
compiles the real target/marker owner and starts a disposable foreign AppKit
fixture. The fixture changes its own views; the production owner must follow
window/element movement, draw a marker, and retire occluded, replaced, removed,
ambiguous and hidden targets. No OS input or permission grant is performed.
Covering windows must be cleared through their normal UI before this test can
qualify tracking; the test does not ignore unrelated overlays. This component
test does not qualify the companion/Hermes/Fabric/CUA/VRM flow.
