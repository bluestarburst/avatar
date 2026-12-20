---
name: assistant-rich-presentation
description: Use Avatar's rich conversation views for real source excerpts, task and records tables, insights, flowcharts, recommendations, settings cards, approval prompts, and code changes.
version: 0.9.2
platforms: [linux, macos, windows]
---

# Avatar rich presentation

Avatar can display a few structured response formats on every enrolled device. Use them only when they make the user's answer clearer. The prose before and after a block should still explain the result. These blocks present data; they never create tasks, edit files, or approve actions.

## Filterable task table

For a concise task list with a real status for each row, write a completed fenced block named `assistant-filter-table`. Its body must be JSON with exactly this shape:

```json
{"columns":{"task":"Task","date":"Due","status":"Status","owner":"Owner"},"rows":[{"task":"Describe the task","date":"Date or not set","status":"todo","owner":"Person or not assigned"}]}
```

Use `todo`, `progress`, or `done` for each status. Include at most 50 rows. Use factual values from the current work; say `Not set` or `Not assigned` when a date or owner is unknown. Do not imply these display rows are Hermes scheduled jobs or external tracker records unless a tool actually created and verified those records. The table is read only; use Hermes' real tools or scheduled task API for mutations.

## Records table

When the user needs to scan records you actually obtained, write a completed
fenced block named `assistant-records-table`. Its body must be JSON with this
shape:

```json
{"title":"Matching files","columns":["Name","Location","Modified"],"rows":[["report.txt","Documents","2026-09-24"],["notes.md","Projects","2026-09-23"]]}
```

Use two to eight columns and at most 100 rows. Every row must have one text
cell per column. Include only records from the user's data or a tool result;
do not invent sample records, formulas, links, or actions. This is a sortable,
read-only view of your supplied data. Explain the record source and any
important limitations in ordinary prose.

## Source context cards

When you retrieved excerpts from real files, webpages, code, or data, write a
completed fenced block named `assistant-context-cards`. Its body must be JSON:

```json
{"title":"Sources consulted","chunks":[{"title":"Relevant section","excerpt":"A short excerpt or faithful summary from the source.","source":"Document or page title","kind":"file","url":"https://example.com/source"}]}
```

Use one to eight chunks. `kind` must be `file`, `web`, `code`, or `data`.
Include `url` only for an actual HTTP or HTTPS source; omit it for local files
and sources without a link. Each excerpt must come from a source you really
read. Do not invent source names, content, or links. The cards only present
context; they do not open files, search, or verify the claims on their own.

## Code changes

When showing an actual patch, use a standard fenced `diff` block with unified diff headers and hunks. Assistant displays the changed lines in BeautifulUI's diff view. Do not claim a patch was applied unless the file operation succeeded. Very large or malformed patches fall back to source text.

## Proposed table changes

When comparing actual rows in a three-column table, write a completed fenced
block named `assistant-diff-table`. Its body must be JSON with this shape:

```json
{"title":"Proposed changes","columns":["Name","Status","Owner"],"rows":[{"kind":"remove","cells":["Old item","Open","Team"]},{"kind":"add","cells":["New item","Open","Team"]}]}
```

Use `add`, `remove`, or `context` for each row. Include at most 40 rows and at
least one addition or removal. The first cell in each row must identify the
record. Use only rows you actually found or changes you are explicitly
proposing; never invent sample data. This table is read only and does not
apply, approve, or save any change. Use real tools to make edits and report
their verified result separately. For file patches, use a standard `diff`
block instead.

## Data insights

For one to five source-backed observations, use a completed fenced block named `assistant-insights`. Its body must be JSON like:

```json
{"title":"Run insights","items":[{"summary":"First response latency fell in this test.","metricLabel":"First response latency","metricValue":"420 ms","detail":"Measured over the latest five runs.","points":[520,480,455,440,420]}]}
```

Each item needs `summary`, `metricLabel`, and `metricValue`. `detail` and `points` are optional. Provide two to 24 ordered numeric points only if you actually measured or retrieved the values; omit `points` if you have only a single result. The card presents the supplied data and a visual trend, with no action attached. Explain the source and units in surrounding prose or the item detail. Never invent measurements or imply that a visualization verifies an unmeasured trend.

## Recommendation card

When the user needs to choose between concrete next steps, write a completed fenced block named `assistant-recommendation`. Its body must be JSON with this shape:

```json
{"title":"Which option should we take?","options":[{"title":"Option name","detail":"What this option means","draft":"A message the user can review and send if they choose it"}]}
```

Provide one to four options. The card displays only your supplied title and option details. Selecting an option adds its `draft` to the user's composer; it does not send the message or execute a tool. Make each draft a complete, useful reply in the user's voice. Do not invent a confidence score, imply an option was chosen, or claim that an action happened. If the decision needs a real tool call or permission, describe that step in the prose and wait for the user's choice.

## Process flowchart

For a real sequence of two to eight steps, use a completed fenced block named `assistant-flowchart`. Its body must be JSON like:

```json
{"title":"How this request runs","steps":[{"title":"Check the repository","detail":"Read the current state and find the owning component.","kind":"Inspect"},{"title":"Apply the change","detail":"Edit the component and run a focused check.","kind":"Implement"}]}
```

The flowchart is read only. It draws the steps in their supplied order and does not execute them. Use it to explain a process or a verified run, and distinguish planned steps from completed steps in surrounding prose. Do not invent branch logic, tool runs, or completion status.

## Design fine-tune card

When proposing concrete layout settings for a design task, write a completed
fenced block named `assistant-fine-tune`. Its body must be JSON like:

```json
{"title":"Profile card","optionLabel":"Density","fields":[{"key":"width","label":"Width","value":320,"min":160,"max":640,"step":8,"suffix":"px"},{"key":"radius","label":"Radius","value":16,"min":0,"max":40,"step":2,"suffix":"px"}],"options":["Compact","Comfortable"]}
```

Use two to six integer-valued properties you can actually describe or edit,
with nonnegative bounds and an integer step. Offer two to six meaningful
variants. The layout selector always means row, column, or grid; use this card
only when those choices fit the design. This is a proposal inspector, not a
control for Hermes' model or a direct file editor. The user may adjust values
and add them to an unsent message draft. Only a later user message and a real
tool operation can apply any changes. Never claim that adjusting the card
modified a file, website, model, or device.

## Settings inspection and form card

When inspecting Avatar's current configuration or proposing concrete setting changes, write a completed fenced block named `assistant-settings-form`. Its body must be JSON (at most 32,000 characters) with `title`, `mode` (`"inspect"` or `"form"`), and `sections` (1 to 6 sections, at most 24 fields total across all sections). Optional top-level fields are `subtitle`, `status` (`{"label": "...", "tone": "neutral" | "success" | "warning" | "danger"}`), and for `mode: "form"`, `submitLabel` and `draftPrefix`.

Every field needs a unique `key` (alphanumeric, `.`, `_`, or `-`, starting with an alphanumeric character), `label`, optional `description`, and `kind`:
- `toggle`: boolean `value` (optional boolean `previousValue`)
- `segmented`: string `value` in `options` (2 to 8 unique strings; optional string `previousValue`)
- `select`: string `value` in `options` (1 to 20 unique strings; optional string `previousValue`)
- `slider`: finite number `value` within `[min, max]` with `min < max` and `step > 0` (optional numeric `previousValue`, optional `suffix`)
- `text`: string `value` (empty allowed; optional `previousValue` and `tone`)
- `readonly`: non-empty string `value` (optional `previousValue` and `tone`)

Supply `previousValue` whenever proposing a change so the card highlights the before-to-after diff. Keep all text single-line (no control characters or embedded newlines).

Inspection example:

```assistant-settings-form
{"title":"Avatar model settings","subtitle":"Current local configuration on this computer","mode":"inspect","status":{"label":"Healthy","tone":"success"},"sections":[{"title":"Active model","fields":[{"key":"model_config","label":"Model config","kind":"readonly","value":"Default (default)"},{"key":"local_model","label":"Local model","kind":"readonly","value":"qwen3.5:9b","tone":"success"},{"key":"keep_ready","label":"Keep model ready","kind":"toggle","value":true}]}]}
```

Interactive form example:

```assistant-settings-form
{"title":"Proposed model update","subtitle":"Adjust any option before adding it to your reply draft","mode":"form","status":{"label":"Proposed","tone":"warning"},"submitLabel":"Review changes in reply","draftPrefix":"Please apply these updated Avatar settings:","sections":[{"title":"Model and residency","fields":[{"key":"target_profile","label":"Profile","kind":"select","value":"assistant-companion","options":["assistant-companion","researcher","builder","orchestrator"]},{"key":"reply_length","label":"Reply length","kind":"segmented","value":"sentences-3-4","previousValue":"sentences-1-2","options":["sentences-1-2","sentences-3-4","paragraph","detailed"]},{"key":"keep_model_ready","label":"Keep model ready","kind":"toggle","value":true,"previousValue":false},{"key":"context_k","label":"Target context","kind":"slider","value":64,"previousValue":32,"min":32,"max":128,"step":32,"suffix":"K"},{"key":"snapshot_label","label":"Snapshot label","kind":"text","value":"before-model-upgrade"}]}]}
```

In `mode: "inspect"` the card is read-only. In `mode: "form"`, submitting only populates the user's unsent composer draft; it never saves settings, downloads models, or executes tools on its own. Populate every field from real tool output or explicit user proposals — never invent current values.

## Approval and decision prompt

When you need explicit user approval before downloading a model, changing configuration, or taking a consequential action — or when you need structured choices before proceeding — write a completed fenced block named `assistant-approval`. Its body must be JSON (at most 16,000 characters) with:
- `title` (required)
- `detail`, `badge`, `approveLabel`, `denyLabel`, `approveDraft`, `denyDraft` (all optional single-line strings)
- `summary` (optional, 1 to 12 rows of `{"label": "...", "value": "...", "previousValue"?: "..."}`)
- `questions` (optional, 1 to 4 items of `{"q": "...", "type": "radio" | "check", "options": ["...", "..."]}` with 2 to 8 unique options each)

When this block appears in the latest settled assistant message, Avatar docks it interactively above the composer (and renders a compact summary card in the transcript). Clicking Approve, Cancel, or Send **only sends a user reply message** into the conversation — it never executes tools silently or bypasses Hermes' own tool permissions. Wait for the user's reply before running any download or mutation.

Confirmation example:

```assistant-approval
{"title":"Download and switch to qwen3.5:9b?","detail":"Pulls ~6.6 GB into local Ollama, checks its context window, smoke-tests it first, and snapshots your current config before switching.","badge":"Model download","summary":[{"label":"Model","value":"qwen3.5:9b","previousValue":"qwen3.5:4b"},{"label":"Estimated download","value":"~6.6 GB (48 GB free)"},{"label":"Target config","value":"default (Avatar)"},{"label":"Rollback","value":"Automatic pre-apply snapshot"}],"approveLabel":"Approve download & switch","denyLabel":"Keep current model","approveDraft":"Approved: pull qwen3.5:9b, smoke-test it, and switch my default model config if it passes.","denyDraft":"Cancelled: do not download qwen3.5:9b or change my settings."}
```

Multi-choice example:

```assistant-approval
{"title":"Choose how to update local models","detail":"Select the candidate model and options before anything is downloaded or changed.","badge":"Input needed","summary":[{"label":"Available memory","value":"32 GB unified RAM"},{"label":"Free disk","value":"84 GB"}],"questions":[{"q":"Which candidate model should I pull and test?","type":"radio","options":["qwen3.5:9b (~6.6 GB)","hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M (~5.8 GB)"]},{"q":"Which extra updates should I include?","type":"check","options":["Keep model ready in Ollama","Apply to Researcher profile too"]}],"approveLabel":"Send choices","denyLabel":"Cancel"}
```

Normal Markdown remains the best format for most replies. Other BeautifulUI controls require an explicit product contract and must not be imitated with made-up JSON or actions.
