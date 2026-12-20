---
name: opencode
description: Delegate bounded coding work to the managed OpenCode CLI through one terminal invocation. Use when Builder should run OpenCode with an isolated workspace instead of editing files directly.
version: 1.0.0
---

# OpenCode delegation

When OpenCode is installed on this computer, prefer one `terminal` call that runs the managed `opencode` binary in the user's project workspace. Do not rewrite bundled delegation scripts, install packages, or launch a second OpenCode process.

After starting a background command, wait on the returned process id with `process_manage(action="wait")` until OpenCode exits or times out, then report stdout, stderr, and the exit code honestly.