# Motion quality

## Review a change

Use the Assistant viewer with the Avatar checkout you intend to ship. From
the Assistant root, replace AVATAR with its absolute path. Confirm the
printed renderer and commit. Keep recordings local.

```sh
pnpm avatar:review all --source AVATAR
pnpm avatar:review belly --source AVATAR --compare HEAD
pnpm avatar:review interactions --source AVATAR
pnpm avatar:review native --source AVATAR
```

The first command needs FFmpeg. The last uses a disposable window on
Windows. For a new script pass its JSON path in place of the motion name.
Use a revision from before the change as the comparison baseline.

- Watch once at desktop size with the label hidden. Identify one action
  from the silhouette. A support hand should help explain the action.
- Scrub entry, contact, hold, release and return. Interrupt mid-reach.
  Check the other hand and the supporting leg as well as the moving limb.
  Test a partial gesture over a moving base and check the return phase.
- For face contact, turn the head. Keep eyes visible and hands on their
  own sides. For pointing, check the fingertip. For carrying, check both
  palms against the moving target. A free-space replay cannot show grip.
- Try both sides, different arm lengths, a seated base when supported,
  and near and far views. Check silhouette and clothing on the actual model.
  The normalized rig cannot detect hair, glove or sleeve intersections.

## What the checks cover

Run `node --test tests/movement-quality.test.mjs tests/motion-script.test.mjs`
in this package. The catalogue test samples the normalized rig at 60 Hz
through entry and release, with at most ten seconds of each script. It
includes a generated-style partial script with extreme wrist offsets.
It checks the final hand quaternion in world space as well as joint
positions. A stationary wrist can still turn the palm inside out.

These are animation tuning limits. The final pass aims for at most 600
degrees per second of hand rotation and prioritizes a 55 degree bend cone
when the elbow moves quickly. The catalogue fails at 16 degrees per frame
at 60 Hz. Roll is carried by the forearm around the actual wrist link.
A separate test reverses the hand at 24, 60 and 120 Hz and verifies that
the contact point and underlying clip survive. Generated targets with
explicit palm and finger axes within about six degrees of parallel or
antiparallel are rejected. An omitted palm can use a stable fallback.

## Findings from the 80-entry viewer catalogue at 42dc81e

Sampled three moments per entry on the selected VRM and re-rendered 16
clips after changes. Peak turns below are rounded degrees in one 60 Hz
step on the test rig, independent of the 24 fps video.

| Motion | Finding | Change |
| --- | --- | --- |
| belly, shy peeks | Hands met in front of the chest or covered the face | Anchor each wrist to the turned head, direct palms inward and lower elbows. Check sustained jaw contact in belly. |
| think | The pointing finger could cross the face | Follow the jaw on one side. |
| stretch | The high reach left little room above the fingers | Lower both targets and narrow the side bends. |
| greeting | Floating idle held the hands down during the wave | Yield idle arm control while the mixer gesture plays. |
| travel-recline, cloud | Peak turns of 144 and 27 degrees | Both fell to 14 degrees. |
| drive-carry and its skip variant | 38 degrees | Both fell to 11 degrees. |
| drive-scroll in both directions | 49 degrees | Both fell to 14 degrees. |
| drive-type | 29 degrees | Fell to 12 degrees. |

Seated and lying greetings still use the selected wave clip. The arm
passes near the hair on this model. Peek and drive variants depend on
the window edge or target for their meaning. Review those in context.
A passing catalogue cannot establish intent or certify every generated pose.
