---
name: assistant-hermes-scheduled-work
description: Create or manage Hermes scheduled jobs from an Assistant chat when the ACP cronjob tool is unavailable.
version: 1.1.0
---

# Hermes scheduled work

Use Hermes' `cronjob_manage` tool when it is available. In ACP sessions where Hermes withholds that tool, use the terminal's `hermes cron` CLI. It uses this profile's `HERMES_HOME`, job store, and scheduler. Do not create an OS cron entry or a second scheduler.

Read `hermes cron --help` and the relevant subcommand help before changing a job. Before creating or resuming a job, run `hermes cron status`. If it says the gateway is not running, the job will not fire: use Hermes' own host gateway setup or start command appropriate to this machine, then check status again. Do not claim a schedule is active while its scheduler is stopped, and do not start a second per-profile gateway alongside a multiplexing host. Use `hermes cron list` to find an existing job and verify the result after create, edit, pause, resume, run, or remove. Report the actual job ID and schedule. For a job created from an Assistant chat, default to `deliver="bot-chat:assistant-companion"` in the tool or `--deliver bot-chat:assistant-companion` in the CLI, unless the user explicitly chose another supported destination. Hermes delivers to the companion's canonical local Bot Chat; Assistant persists the companion's reply in the main chat and syncs it to enrolled clients. Telegram or another messaging service is not required. If this Hermes release cannot support the destination, report the missing host capability instead of silently choosing local output or another messaging platform. Leave the model unpinned unless the user asks to pin one.

Use the user's requested schedule and task instructions. Ask only for details that cannot be inferred safely, such as a missing time zone for a precise local-time schedule. The Assistant Tasks view reads the same Hermes jobs through its authenticated management API.
