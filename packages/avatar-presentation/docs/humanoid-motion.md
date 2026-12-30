# Floating avatar motion

At desktop size, let one movement carry the gesture. A nod has one clear
downbeat and a small settling motion. A wave tapers toward the last wrist
turn. In conversation, keep the supporting hand closer to the body than
the hand making the point. Save large movements like pushups for requests.

## Review in chat

Run from the repository root. On a fresh checkout run
`pnpm install --frozen-lockfile`.
The command uses installed Edge on Windows and Chrome elsewhere. Set
`AVATAR_REVIEW_BROWSER` to another Chromium executable if needed. It reads
the selected desktop model or accepts `--model path/to/model.vrm`.
It renders this checkout. Pass `--source path/to/checkout` to review another
trusted checkout with its dependencies installed. The command prints the actual
source and the player shows the repository, commit and whether the renderer has
local edits.

```sh
pnpm avatar:review --help
pnpm avatar:review all
pnpm avatar:review flight
# Replay native placement with sample windows and the selected VRM. Requires Cargo.
pnpm avatar:review windows
# Compare two takes per action. Carry uses two palm targets below the sample window.
# Peek includes the top and both side edges.
pnpm avatar:review interactions
# Windows only. Run the actual VRM controller against a disposable hidden HWND.
pnpm avatar:review native
# Same animation and seed at two persistent distances. Checks depth on every frame.
pnpm avatar:review wave --depths
pnpm avatar:review travel-glide --compare HEAD
pnpm avatar:review sitting
pnpm avatar:review sitting-alt
pnpm avatar:review float --compare HEAD
pnpm avatar:review wave --seated --compare HEAD
pnpm avatar:review think --seconds 3
pnpm avatar:review new.json --before old.json --out .artifacts/compare.html
```

Use `flight` to review depth, flight, edge interactions and resting poses.
Use `all` to make one offline gallery of the motion library, travel poses,
resting clips and reactions with the current renderer. It requires FFmpeg
with the libvpx-vp9 encoder on PATH. Select a clip to jump to it or leave
Play all checked to cycle through the gallery. Uncheck it to loop one motion.
Rest clips are excerpts. Alternate rest poses load into their primary slots
so the review skips the normal wait for a pose change. For before-and-after
comparisons, run an individual motion. The public renderer also exports
internal travel, depth, computer-use, hover and hobby scripts. The gallery
plays these as explicit requests. Travel curves use a four-second window
(1.8 seconds for the dash) in place of native progress.

Use `--compare HEAD` for uncommitted work or a trusted earlier commit for
committed changes. Git revisions refer to the selected repository.
The left panel runs that revision's named motion, renderer sources and
bundled assets with current dependencies. The right panel runs the working
tree. Both use the same local VRM, seed, clock and playback window. For a
JSON input, both use the supplied script. Use `--before` to compare different
scripts with the current renderer. Omit comparison for a new motion absent
from the baseline. Supply raw motion scripts, not a CLI request wrapper.

The capture warms up for one second, shows 0.75 seconds of idle, requests the
motion, then records 1.25 seconds of recovery at 24 fps. A one-shot can finish
before the requested window ends. `float` exercises the travel pose in place,
`levitate` plays the scripted flourish, and `idle` shows the resting state
(including the floating overlay where enabled).
This checks the workspace renderer independently of native desktop placement,
window movement and installed animation overrides.

In T3, call `html_preview` on the absolute output path, inspect the result,
then call `html_render` with that path and the returned `contentHeight`.
The HTML also opens offline. Pause, scrub or jump to a phase, then step
one frame at a time. For precise feedback, include the motion, side and
frame number, such as “Float, right panel, frame 61, relax the shoulder.”
Save distinct filenames with `--out` to retain earlier iterations.
The default `.artifacts/avatar-review/<name>.html` is overwritten on rerun.
The file contains rendered images of the local avatar. Keep it private.

## Choosing references

- Use [VRM Animation](https://vrm.dev/en/vrma/) for interchange and
  [three-vrm](https://github.com/pixiv/three-vrm) for runtime integration.
  Check the same motion on short and long arms before adjusting anchors.
- The open-source ozz-animation samples show [weighted blending](https://guillaumeblanc.github.io/ozz-animation/samples/blend/)
  and [two-bone IK](https://guillaumeblanc.github.io/ozz-animation/samples/two_bone_ik/).
  Compare elbow direction and soft extension near the edge of reach.
  Blend the solved local rotations with the live pose using
  [Three.js quaternions](https://threejs.org/docs/pages/Quaternion.html).
- Use [Adobe Mixamo](https://www.mixamo.com/) as a bipedal motion reference.
  Compare the preparation, peak and recovery of a standing gesture in profile.
  Review [Adobe's usage guidance](https://helpx.adobe.com/si/creative-cloud/faq/mixamo-faq.html)
  before considering any asset for distribution.

## Playback checks

1. Watch idle, then play `avatar motion play think`. Stop during the lift
   and again during the hold. Check for a sudden glance or elbow lock.
2. Play `avatar motion play wave` standing and seated. Check that the
   resting shoulder stays quiet and the seated hips stay supported.
3. Replace the playing idle clip. Watch for a frame in the bind pose.
4. Play `avatar motion play levitate` and check the landing at desktop size.
   Compare it with travel between windows, which has its own floating pose.
