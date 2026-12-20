---
name: assistant-avatar-motion
description: Use the avatar CLI to act out a desktop gesture, story, activity or exercise. Author a short JSON motion with poses and props when no existing motion fits.
version: 1.1.0
---

# Acting through the desktop avatar

Use a shell on the computer running the overlay. Act on a physical request or
emphasize one meaningful beat. Ordinary thinking, tool use, speech and idle time
already have automatic animation. Let those run between requests.

## Choose one action

- For a familiar action, play it directly, e.g. `avatar motion play nod`,
  `avatar motion play story --seconds 20` or `avatar motion play pushups --seconds 11`.
  Other built-ins include `read`, `write`, `think`, `talk`, `type`, `investigate`,
  `stretch`, `hum`, `sip`, `phone`, `levitate`, `clap`, `yawn`, `shrug`,
  `present`, `carry` (moves a parcel across), `point` and `wave`.
- Use `avatar motion list` to find saved variants or check a name before saving.
  For a specific sequence, rhythm or prop, adapt one example below. Send the
  whole script once via `avatar motion play -` (JSON on stdin), a single inline
  JSON argument, or `avatar motion play scene.json` (UTF-8 without BOM).
- Append `--save` to a script for a repeatable routine or a user favorite.
  Skip it for one-offs. Choose a fresh name: saving replaces a saved namesake,
  and a built-in name is refused. Up to 200 saved motions.
  Replay with `avatar motion play <name>`. Delete a saved copy with
  `avatar motion remove <name>`.
- `avatar motion stop` ends a request. For real ongoing background work,
  `avatar background explore` cues reading and `avatar background research`
  cues investigation when free. Clear with `avatar background clear`.
  These cues only affect appearance.

Play returns on acceptance. If the overlay is closed, report that. For a validation
error, correct the named field before resubmitting. If `deferred`, it is
sitting and a standing motion waits up to ten minutes for it to stand. Avoid
retry loops.
Reduced motion, dragging or lying down can prevent playback. A script can
mime a drag or point in a direction. It cannot target screen pixels, highlight
or move UI, operate the mouse, or write real text. Keep real actions separate.

## Plan the beats

- Use strict JSON, at most 64 KiB. Give `name` 1–40 lowercase ASCII letters,
  digits or dashes, starting with a letter or digit. Optional `label` is a
  short display name. Use `duration` in seconds (0.3–30) and 1–64 `keys`.
- Default to one shot and omit `--seconds`. With `"loop":true`, duration is
  one cycle. Playback defaults to the longer of 8 seconds or two cycles.
  Use `--seconds N` (0.5–120) to limit playback, ideally to whole cycles; for
  a one shot it can only cut playback short, never repeat it.
- Fields are checked strictly: unknown keys are rejected, booleans such as
  `loop` and `hold` must be JSON `true`/`false`, and each hand target needs
  `at` or `offset`.
- Default `stance` is `any`. Keep seated gestures above the lap. Use `stand`
  for legs, floor work, floating or wide sweeps (`present` stands).
  `"hold":true` discourages wandering.
  `"gaze":"own"` suppresses ordinary cursor tracking for reading or a
  deliberate head turn. Interface attention can still take priority.
- Start with 3–8 keys. Set increasing `t` fractions from 0 to 1. In a 4 s
  scene, 0.25 means 1 s. Make a small preparation opposite the main sweep,
  lead with the head by 0.1–0.25 s, then let the hand settle. Repeat a pose
  to hold it for 0.3–0.6 s before recovery.
- `ease` applies **into** a key. Use default `inOut` for a soft start and stop,
  `in` to accelerate, `out` for a quick start and `linear` for a pen stroke.
- Each bone, hand, face expression and root axis interpolates independently
  between keys that specify it. A single value applies throughout, even before
  its key. Omission continues interpolation. For a one-shot, bookend changing
  offsets with zeros and reaching hands with `null`. For loops, match the first
  pose at 1 or leave time after the last key to blend back across the seam.

## Place the wrists first

Use `hands.left` and `hands.right` from **its** perspective. Each target
replaces that hand's entire target. Repeat `at`, `offset` and `shape` as needed.
The arm solver aims the wrist and limits reach. Avoid also posing that arm.

- `at` is a live anchor or an [x,y,z] vector from the hips. `offset` adds a
  vector in the same units. 0.05 means 5% of body height. Positive x goes
  **outward for each hand**, y up, z forward from its body. Negative x moves
  inward and can cross the center. Equal positive x offsets mirror the hands.
- Start at `front` (0.06 below and 0.24 ahead of the chest) with
  `[0.07,-0.06,-0.04]` for a two-hand grip. Try `chest` plus
  `[0.12,0,0.12]` to explain, `out` plus `[-0.13,-0.08,0.1]` to present,
  or `chin` plus `[0.01,-0.035,0.02]` to ponder. Adjust by 0.01–0.03.
- Also available are `hips`, `belly`, `lap`, `hip`, `side`, `back`, `mouth`,
  `eyes`, `forehead`, `top`, `ear`, `shoulder`, `up`, `forward`, `floor`.
  Offset away from the shoulder joint. Keep `elbow` consistent (`down` by
  default, `out` for a wider bend).
- `shape` sets absolute finger curls. Choose `relaxed`, `open`, `fist`, `point`,
  `peace`, `thumbsUp`, `pinch` or `grip`. For a carry, reach open, grip at the
  same wrist position, lift, move across, lower, open and release with `null`.
- Optional `direction` [x,y,z] (same axes as `offset`) points from wrist to
  fingertips, and `palm` (`in`, `up`, `down`, `front` or `back`, default `in`)
  says which way the palm faces; `palm` requires `direction`. Use them
  for a palm-up offer (`[1,0.35,0.45]`, `up`),
  a pointing hand (`[1,0.1,0.2]`, `down`) or a wave (`[0.2,1,0.1]`, `front`).
- Use one or two `props` (six maximum). Give each a `kind`. Use `hand` of
  `both` for a `book`, `laptop` or `parcel`, `left` for a `notepad`, `right` for a
  `pen`, `mug`, `magnifier`, `phone`, `dumbbell` or `wand`. A `lightbulb` or
  `symbol` floats by the head.
  Use one glyph for symbol `text` (four code points maximum). Put `sparkles`
  on a hand or `head`. For sparkles, `both` puts them below the hips.
  Optional `color` is `#rrggbb` where supported. Time `from` and `to` as cycle
  fractions around the grip. Leave room for 0.06 of the cycle at each edge
  for scaling. Omit both to keep the prop throughout.

## Add weight and expression

`bones` are **additive local XYZ rotations in degrees over the current clip**.
Zero leaves its pose intact. Start small since parent and child turns add up.

- For `hips`, `spine`, `chest`, `upperChest`, `neck`, `head`, +x pitches
  forward (look down), +y yaws to its left, +z rolls toward its right shoulder.
  Try 3–8° of spine lean, 5–15° head turns, 3–6° tilt or 15–24° down to read.
- Prefix limb names with `left` or `right`, e.g. `leftShoulder`. For a shrug,
  try +8° left Shoulder z and −8° right. With arms extended sideways,
  Shoulder, UpperArm, LowerArm and Hand twist around x, swing forward with
  −y on its left or +y on its right, and lift with +z left or −z right.
  Clip rotations change those directions. Prefer wrist targets.
- From standing, −x on UpperLeg brings the knee forward, +x on LowerLeg
  bends the knee back and +x on Foot points toes down. Try −10° thigh
  and +20° knee while floating. Use y for twist and z for lateral tilt.
- `root.y` adds height (−0.9 to 1.5, try 0.06 for a float). `root.yaw`
  adds a turn (±180°, positive toward its left). No scripted scale or x/z travel.
- `face` blends named weights from 0 to 1. Try 0.2–0.5 of `happy`, `relaxed`,
  `surprised`, `sad` or `angry`. Leave `blink`, `aa` and `oh` free during speech.

## Complete scripts

### Read a passage, glance up, then find the line again

Keep the book steady by keying each grip once. Let the head do the scan.

```json
{"name":"read-glance","duration":6,"loop":true,"gaze":"own",
 "props":[{"kind":"book","hand":"both"}],
 "keys":[
  {"t":0,"hands":{"left":{"at":"front","offset":[0.07,-0.06,-0.04],"shape":"grip"},"right":{"at":"front","offset":[0.07,-0.06,-0.04],"shape":"grip"}},"bones":{"spine":[5,0,0],"head":[19,4,0]},"face":{"happy":0.1}},
  {"t":0.46,"bones":{"head":[21,-4,1]},"face":{"happy":0.1}},
  {"t":0.6,"bones":{"head":[-3,0,4]},"face":{"happy":0.4}},
  {"t":0.72,"bones":{"head":[-3,0,4]}},
  {"t":1,"bones":{"head":[19,4,0]},"face":{"happy":0.1}}
 ]}
```

### Tell the moment a star appeared

Dip, look up, then sweep a hand toward the reveal. Give the audience a beat.

```json
{"name":"star-reveal","duration":3.6,"gaze":"own",
 "props":[{"kind":"sparkles","hand":"right","from":0.43,"to":0.77}],
 "keys":[
  {"t":0,"hands":{"right":null},"bones":{"head":[0,0,0]},"face":{"surprised":0}},
  {"t":0.2,"hands":{"right":{"at":"belly","offset":[0.04,0,0.06],"shape":"relaxed"}},"bones":{"head":[6,3,0]}},
  {"t":0.39,"bones":{"head":[-10,-15,3]},"face":{"surprised":0.45}},
  {"t":0.45,"ease":"out","hands":{"right":{"at":"up","offset":[0.13,-0.15,0.11],"shape":"open"}}},
  {"t":0.61,"hands":{"right":{"at":"up","offset":[0.13,-0.15,0.11],"shape":"open"}},"bones":{"head":[-10,-15,3]}},
  {"t":0.8,"hands":{"right":{"at":"front","offset":[0.12,0,0],"shape":"relaxed"}},"face":{"surprised":0}},
  {"t":1,"hands":{"right":null},"bones":{"head":[0,0,0]}}
 ]}
```

### Jot two lines on a notepad

Anchor the pad and move only the pen hand. Lift slightly between strokes.

```json
{"name":"quick-notes","duration":3,"loop":true,"gaze":"own",
 "props":[{"kind":"notepad","hand":"left"},{"kind":"pen","hand":"right"}],
 "keys":[
  {"t":0,"bones":{"head":[21,3,0],"spine":[6,0,0]},"hands":{"left":{"at":"front","offset":[0.06,-0.09,-0.02],"shape":"grip"},"right":{"at":"front","offset":[-0.04,-0.05,-0.06],"shape":"pinch"}}},
  {"t":0.32,"ease":"linear","hands":{"right":{"at":"front","offset":[0,-0.055,-0.06],"shape":"pinch"}}},
  {"t":0.41,"hands":{"right":{"at":"front","offset":[-0.02,-0.04,-0.07],"shape":"pinch"}}},
  {"t":0.5,"hands":{"right":{"at":"front","offset":[-0.04,-0.065,-0.06],"shape":"pinch"}}},
  {"t":0.83,"ease":"linear","hands":{"right":{"at":"front","offset":[0,-0.07,-0.06],"shape":"pinch"}}},
  {"t":1,"hands":{"right":{"at":"front","offset":[-0.04,-0.05,-0.06],"shape":"pinch"}}}
 ]}
```

### Curl a dumbbell

Use a controlled descent and a short pause at the top of each rep.

```json
{"name":"slow-curl","duration":2.8,"loop":true,"stance":"stand","hold":true,
 "props":[{"kind":"dumbbell","hand":"right"}],
 "keys":[
  {"t":0,"hands":{"right":{"at":"hip","offset":[0.03,0,0.09],"shape":"grip"}},"bones":{"spine":[0,0,0]}},
  {"t":0.18,"hands":{"right":{"at":"belly","offset":[0.15,0,0.09],"shape":"grip"}}},
  {"t":0.38,"hands":{"right":{"at":"chest","offset":[0.14,0,0.02],"shape":"grip"}},"bones":{"spine":[3,0,0]}},
  {"t":0.5,"hands":{"right":{"at":"chest","offset":[0.14,0,0.02],"shape":"grip"}}},
  {"t":0.74,"hands":{"right":{"at":"belly","offset":[0.15,0,0.09],"shape":"grip"}}},
  {"t":1,"hands":{"right":{"at":"hip","offset":[0.03,0,0.09],"shape":"grip"}},"bones":{"spine":[0,0,0]}}
 ]}
```
