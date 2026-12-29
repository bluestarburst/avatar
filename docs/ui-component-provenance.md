# UI component provenance and licenses

This document records the source and runtime boundary for Assistant's shared
conversation UI. It is an engineering inventory, not a replacement for the
license texts shipped by the package manager.

## Beautiful UI conversation harness

The shared source under `packages/beautiful-ui/src/atoms` and
`packages/beautiful-ui/src/primitives`, plus its foundation CSS, is copied
from [Beautiful UI](https://github.com/slev12397/beautiful-ui) at commit
`44a274e598395ab61e7c96c26fda2758780253b7`. The upstream MIT license is
included at `packages/beautiful-ui/src/LICENSE`.
Desktop and mobile native bundles include that license, the AI Elements
attribution notice, and this provenance file as `licenses/` resources.

`IceCreamHarness.tsx` is the production Tauri chat shell, including real
conversation tabs and the floating composer. It accepts Assistant's existing
conversation projection and pending decisions; it contains no demo scenarios
or independent agent runtime. Desktop and mobile chat render Beautiful UI
loading, streaming, thinking, tools, task rows, cited context, code, prompt
bar, and approval components. Persisted and live tool calls render inline in
the chat with Beautiful UI's Thinking State, Task Rows, and Tool Chips. The
floating viewer is only the draggable Agent Screen and displays the latest
real computer capture. Its floating preview has no outer card, padding, or caption;
the grip is overlaid on the image, and the whole image supports pointer dragging
and arrow-key movement. Hover/focus darkens the image with a grab cursor; dragging
does not open the expanded viewer. Click/Enter expansion remains accessible.
The host stores bounded textual result content from
Hermes' ACP completion blocks and syncs it with the conversation. The native
boundary normalizes supported multimodal results into readable text and
immutable, byte-verified image references attached to the exact tool part.
Raw binary/base64 data is not transcript prose. Images live in the native media
store; authorized clients receive saved assets through the existing OpenRTC
file-transfer avenue. Saved results can render after chat reopening and process
restart. The floating frame is separate: one frame per selected chat is held
in memory until another capture replaces it or the user switches chats.
Completed fenced `diff`, `patch`, and `udiff`
responses render their actual unified-diff rows in Beautiful UI's code diff
view; malformed or oversized patches remain plain source text. Completed
`assistant-diff-table` JSON fences render bounded, agent-authored proposed
table changes in Beautiful UI's Diff Table. The production path is read only:
it has no demo flavor rows or Apply action, and the footer counts actual
additions and removals. Invalid payloads remain visible as source text.
Completed
`assistant-filter-table` JSON fences render bounded, agent-authored task rows
in Beautiful UI's filter table, with counts derived from those rows. Invalid
payloads remain visible as source text; the renderer never inserts sample rows.
Completed `assistant-recommendation` JSON fences render the agent's options in
Beautiful UI's Recommendation Card. Choosing one copies its proposed reply to
the unsent chat draft; it never executes the option or supplies a synthetic
confidence score. The managed Hermes home receives an
`assistant-rich-presentation` skill so Hermes can choose these formats.
Completed `assistant-records-table` JSON fences render bounded, agent-authored
recordsets in a read-only adaptation of Beautiful UI's Records Table. Local
sorting changes only the presentation; invalid payloads remain source text.
Completed `assistant-context-cards` JSON fences render bounded excerpts with
named sources in Beautiful UI's Context Cards. Optional source links must use
HTTP or HTTPS; invalid payloads remain source text. The managed presentation
skill instructs Hermes to use this format only for material it actually read.
Completed `assistant-fine-tune` JSON fences render bounded, agent-authored
design properties in Beautiful UI's Fine-tune Card. Users can adjust the
values and add a summary to an unsent chat draft; the card never changes a
file, device, or Hermes setting itself. Invalid payloads remain source text.
Selection Actions now attaches to text the user selects in a completed
assistant reply on desktop or mobile. Its Beautiful UI bar can add an explain,
improve, shorten, grammar, or custom instruction to the unsent composer draft.
It does not simulate a rewrite or run Hermes until the user sends the draft.
Assistant updates only an unmodified managed copy and preserves user edits.
This skill describes display formats; it does not add a tool executor or change
Hermes' agent loop.
For a new managed Hermes home, Assistant sets Hermes' native
`skills.auto_load` to `assistant-rich-presentation` and
`assistant-hermes-scheduled-work` so ACP sessions receive the display contract
and know how to use Hermes' own scheduler when ACP withholds `cronjob_manage`.
Assistant upgrades its exact former one-skill generated default; custom skill
lists remain authoritative.
Mobile also
uses the shared welcome screen,
message renderer, and composer, with virtualized long transcripts and phone
navigation. The desktop sidebar follows Beautiful UI's layout and
gliding hover pattern. Beautiful UI's Search field drives Assistant's real,
host-ranked conversation search; its sample flavor results are never mounted
in the product. Framer
Motion animates tabs, sidebar, page changes, and dialog entry. Sidebar icons
use Lucide in place of the commercial Central icon package. Inter and
JetBrains Mono are bundled from Fontsource for the Tauri WebView.

The current `ConversationPart` protocol has text, reasoning, tool, source,
status, and error parts. Agent Screen shows a real, transient capture when a
completed Hermes computer-use tool call supplies a validated screenshot from
Hermes' local cache. The desktop host projects that capture only to subscribed,
paired conversation members through the dedicated `assistant_screen` OpenRTC
protected message channel. It uses the existing bounded native message framing
(16 KiB chunks, 12 MiB maximum reassembled capture, bounded pending assemblies)
and a receipt matched to the peer, conversation, run and capture. A local write
alone does not confirm receipt. The mobile client accepts the capture only from
its enrolled host for the selected chat. Frame bytes remain in memory and never
enter conversation history, device sync logs or the mobile workspace store.

The former raw-stream approach did not receive images on iOS. Inspection of the
installed OpenRTC 2.8.8 Tauri plugin showed that its raw application stream
projection requires a host handoff absent in Assistant. The dedicated protected
message channel uses the same SDK-owned intake as working conversation traffic;
Assistant does not install a raw stream router or change transport lifecycle.
Thirteen focused codec, framing, channel and route tests pass. On 2026-09-25,
the rebuilt desktop captured a real 3456 x 2234 screen image through Hermes,
rendered it inline, and delivered it to the selected chat in the iPhone 17
simulator's floating Beautiful UI AgentScreen. This used the protected message
channel and a real Granite 4 3B tool call with Hermes tool search disabled.
See `hermes-goal-verification.md` for the evidence and remaining per-app capture
limitation; this does not prove durable image history or every reconnect case.

The default
0.8B local model did not select
the computer-use tool when explicitly asked during this check; that model is
retained as the user's memory-saving default, with larger models available by
choice.

The Beautiful UI insight carousel now accepts bounded, source-backed
`assistant-insights` blocks from completed Hermes replies. Each page displays
supplied text, a value, and an optional numeric trend; it has no action button.
The Beautiful UI flowchart also accepts bounded `assistant-flowchart` blocks
for a linear, read-only process. It uses the supplied step names and details
without the source component's ice cream sample or editable conditions.
Only typed, host-authored payloads appear as data-specific cards in a
conversation; no source example's sample data is rendered as a result.

## Named primitive mapping, 2026-09-26

This closes the source mapping portion of finish item 8. The table describes
production imports and supported, bounded completed-message formats; it does
not claim that every format has been exercised by a real model on both devices.
`BeautifulMessage.tsx` owns shared rendering and rejects malformed/oversized
structured blocks to visible source text. Display interactions do not execute
Hermes or change files/settings; effectful choices become unsent drafts.

| Requested primitive | Production surface or supported message input | Owning source |
| --- | --- | --- |
| Loading State | Transcript/history loading and working states | `ConversationPanel.tsx`, `MobileApp.tsx`, `LoadingState.tsx` |
| Thinking | Pending replies and reasoning parts | `BeautifulMessage.tsx`, `ThinkingState.tsx` |
| Streaming Text | Real streaming text parts; same renderer for settled text | `BeautifulMessage.tsx`, `StreamingText.tsx` |
| Approval Card | Actual ACP permission decisions; allow/deny callbacks | `ApprovalCenter.tsx`, mobile pending approvals, `ApprovalCard.tsx` |
| Tool Chips | Settled tool parts with readable results and saved image loaders | `toolPresentation.ts`, `ToolChips.tsx` |
| Task Rows | Active pending/running/approval-required tool parts | `toolPresentation.ts`, `TaskRows.tsx` |
| Chat | Real tabs/transcript/approvals/composer composition. The scripted `ChatComposer` gallery is not a runtime input. | `IceCreamHarness.tsx`, `BeautifulMessage.tsx`, `LivePromptBar` |
| Prompt Bar | Shared real draft, send/cancel and microphone controls | desktop `PromptComposer.tsx`, mobile `chatComposer`, `PromptBar.tsx` |
| Recommendation Card | Completed `assistant-recommendation` fence; add chosen proposal to draft | `parseRecommendation.ts`, `RecommendationCard.tsx` |
| Context Cards | Source parts and completed `assistant-context-cards`; allowlisted source links | `BeautifulMessage.tsx`, `parseContextCards.ts`, `ContextCards.tsx` |
| Diff Table | Completed `assistant-diff-table`; read-only proposed row changes | `parseDiffTable.ts`, `DiffTable.tsx` |
| Records Table | Completed `assistant-records-table`; local sorting | `parseRecordsTable.ts`, `RecordsTable.tsx` |
| Filter Table | Completed `assistant-filter-table`; counts from actual supplied rows | `parseFilterTable.ts`, `FilterTable.tsx` |
| Sidebar Nav | Desktop production navigation; mobile uses its compact shared drawer | `MeshSidebar.tsx`, `LiveSidebarNav`, `MobileConversationSheet` |
| Search | Host-ranked desktop conversation search; mobile shared conversation search | `MeshSidebar.tsx`, `LiveSearchField`, `ConversationSearch` |
| Flowchart | Completed bounded linear `assistant-flowchart`; read-only process | `parseFlowchart.ts`, `BeautifulFlowchart.tsx` |
| Insight Cards | Completed `assistant-insights`; supplied values/trends with no fake actions | `parseInsights.ts`, `BeautifulInsights.tsx` |
| Code Block | Settled code fences and parsed unified diff fences; copy actual source | `BeautifulMessage.tsx`, `parseUnifiedDiff.ts`, `CodeBlock.tsx` |
| Fine-tune Card | Completed `assistant-fine-tune`; adjust proposed values and add to draft | `parseFineTune.ts`, `BeautifulFineTune.tsx`, `FineTuneCard.tsx` |
| Selection Actions | Selected completed assistant text; chosen instruction goes to draft | `useTranscriptSelection.ts`, `LiveSelectionActions`, both conversation views |
| Agent Screen | Latest verified computer capture; image-only draggable preview and expanded screen | `FloatingAgentScreen.tsx`, `AgentScreen.tsx` |

The existing managed `assistant-rich-presentation` skill supplies Hermes the
completed-message format contract. Tool results remain tool parts, while
structured reply cards remain completed host-authored text formats. There is
no new agent tool catalog, UI executor, or showcase screen.

Native evidence to date includes thinking, real tool events, expanded readable
results, saved images after restart and the user-confirmed floating-image
hover/drag/click behavior. Native approvals, all typed-card layouts and the
simulator keyboard/dialog/focus pass are not inferred from the import map.
The current mobile model-access defect is tracked in `hermes-goal-verification.md`.

## T3 Code settings UI

The settings surfaces on desktop and iOS copy the visual design of the settings
UI in [T3 Code](https://github.com/pingdotgg/t3code) at commit
`0fbd32628b41e1de98f14b2ac178b50409cabc91`, copyright 2026 T3 Tools Inc., under
the MIT license included at `packages/ui/LICENSE.T3-CODE`. Desktop and mobile
native bundles include that license as a `licenses/` resource.

Copied: the system font stacks and type scale, the readable page width, section
headers, grouped rows with hairline dividers, the title-left/control-right row
that stacks below 32rem, the grouped section sidebar, and switch, select, button
and input styling. The upstream sources are
`apps/web/src/components/settings/{settingsLayout,SettingsGroup,SettingsSidebarNav}.tsx`,
`apps/web/src/components/WorkspacePageContainer.tsx`,
`apps/web/src/components/ui/{switch,select,button,input,textarea}.tsx` and
`apps/web/src/index.css`.

The upstream Tailwind classes were adapted into `packages/ui/src/settings.tsx`,
`select.tsx`, `switch.tsx`, `SettingsLayout.tsx`, and `settings-layout.css`,
over Base UI controls and Assistant's theme tokens, and re-exported by desktop
through `apps/desktop/src/design/index.ts`. No T3 Code package, color palette,
settings behavior or data flow was imported. The font stack applies to settings
only; chat keeps its bundled fonts.

### Settings headings

Every settings title goes through `SettingsHeading` in `packages/ui/src/settings.tsx`;
`SettingsLayout` and `SettingsSection` already use it.

| Level | Size | Use |
| --- | --- | --- |
| `page` | 28px | The page title, once, drawn by the layout |
| `feature` | 20px | The one thing a page or subpage opens with |
| `section` | 16px | The name of a card or group |
| row title | 14px | `SettingsRow` and `ToggleField` |

Headings, and any text outside a card, start at the left edge of the column,
level with the cards. Do not add left padding to them.
`apps/desktop/tests/settings-headings.test.tsx` fails when a level is not
smaller than the one above it, or when a settings file sizes its own heading.

## Source-installed conversation patterns

`@assistant/ui` keeps its conversation presentation source for other consumers
in this repository. Desktop and mobile chat no longer mount these shared chat
components:

- `packages/ui/src/components.tsx` owns `Conversation`, `Message`, `Bubble`,
  `PromptInput`, `Reasoning`, `Sources`, `ToolCard`, `ResponseActions`, and the
  short/long transcript boundary.
- `packages/ui/src/MessagePartRenderer.tsx` maps the normalized Assistant
  `ConversationPart` union to those presentation primitives. It renders
  sanitized GFM text/code, collapsed reasoning, Fabric tool state, source
  links, status/error state, and copy/retry actions.

Those component shapes and naming conventions are adapted from
[Vercel AI Elements](https://github.com/vercel/ai-elements), copyright 2023
Vercel, Inc., licensed under
[Apache License 2.0](https://github.com/vercel/ai-elements/blob/main/LICENSE).
The Assistant copies no AI transport or model-runtime ownership with those
patterns. There is no `ai`, `@ai-sdk/*`, or AI Elements runtime dependency;
normalized host/OpenRTC events are the only message input.

Keep this attribution when distributing or substantially copying the local
conversation source. If an upstream AI Elements component is source-installed
later, record its upstream file and revision here, preserve any source header,
and include the Apache-2.0 license with the distribution.

## Desktop design system

The desktop token sheet and primitives in `apps/desktop/src/design` are
adapted from [t3code](https://github.com/pingdotgg/t3code) at commit
`b80531d6fbcb8e3451595c2ccd0900a5b6fc7792`, copyright 2026 T3 Tools Inc.,
licensed under MIT. The license is included at
`apps/desktop/src/design/LICENSE.t3code` and shipped in the desktop bundle as
`licenses/T3CODE-LICENSE`.

| Assistant file | Upstream source (`apps/web/src/…`) | Changes |
| --- | --- | --- |
| `design/desktop.css` | `index.css` theme tokens | Zinc palette, primary hue, radii and popover shadow kept; renamed hover surface from `accent` to `hover`; added bridges for Beautiful UI and HeroUI variables; one five-step type scale |
| `design/button.tsx` | `components/ui/button.tsx` | Same variant/size model on a native button; 32px default height |
| `design/field.tsx` | `components/ui/input.tsx`, `textarea.tsx`, `label.tsx` | Native elements with shared control surface; added `Field`, `Checkbox` |
| `packages/ui/src/switch.tsx` (re-exported via `design/index.ts`) | `components/ui/switch.tsx` | Native checkbox with `role="switch"` instead of Base UI Switch so form tests and labels keep working |
| `packages/ui/src/select.tsx` (re-exported via `design/index.ts`) | `components/ui/select.tsx` | Base UI Select; added `SelectControl`/`SelectField` that keep a persisted unknown value selectable |
| `design/overlay.tsx` | `components/ui/popover.tsx`, `menu.tsx`, `tooltip.tsx` | Base UI Popover, Menu and Tooltip with one floating surface |
| `design/dialog.tsx` | `components/ui/dialog.tsx` | Base UI Dialog; header/body/footer slots and labelled close button |
| `design/feedback.tsx` | `components/ui/badge.tsx`, `alert.tsx`, `kbd.tsx` | Badge tones, `Notice`, `Spinner`, `StatusText` |
| `packages/ui/src/settings.tsx`, `design/settings-layout.tsx` | `components/settings/settingsLayout.tsx`, `SettingsSidebarNav.tsx` | Shared section/row composition on both desktop and mobile plus desktop navigation column; keeps Assistant's search, grouping and focus restoration |

No t3code runtime, state, or server code is copied. `class-variance-authority`
and `tailwind-merge` are used the same way as upstream.

## T3 Code mobile chat patterns

The mobile composer and transcript adapt layout patterns and sizes from the
React Native app in [T3 Code](https://github.com/pingdotgg/t3code) at commit
`38f0adf236d8a6a39b58e869cd0ae87fa2832b1a`, copyright 2026 T3 Tools Inc., under
the MIT license included at `packages/ui/LICENSE.T3-CODE`.

| Assistant file | Upstream source (`apps/mobile/src/…`) | What was adapted |
| --- | --- | --- |
| `apps/mobile/src/mobile.css` (composer), `packages/beautiful-ui/src/primitives/LivePromptBar.tsx` | `components/ComposerSurface.tsx`, `features/threads/composerSendPresentation.ts` | Floating pill that becomes a card when text wraps, 4-line cap, 220ms height transition, soft shadow, bottom inset, quiet secondary buttons and an ink stop button |
| `apps/mobile/src/MobileApp.tsx` (`MobileConversation`), `apps/mobile/src/mobile.css` (feed) | `features/threads/ThreadFeed.tsx`, `threadFeedEndFollow.ts` | Follow the end only while pinned at the end, align short histories to the bottom, 500px overscan, turn spacing and 85% user bubbles with 20px radius |
| `apps/mobile/src/MobileApp.tsx` (`mobile-scroll-to-end`) | `features/threads/floating-working-control.tsx` | 44px round scroll-to-latest button above the composer |
| `packages/beautiful-ui/src/primitives/CollapsibleUserText.tsx` | `features/threads/CollapsibleUserMessageBody.tsx` | Fold user messages taller than 352px to 176px with a fade and "Show full message" / "Show less" |

Only patterns and measurements were reimplemented in React DOM over Assistant's
theme tokens, fonts, avatar, voice, approval and settings cards. No T3 Code
source, colors, icons or package is imported.

## Package dependencies

The exact resolved versions and integrity hashes remain authoritative in
`pnpm-lock.yaml`. The current shared UI uses:

| Package or project | Use | License |
| --- | --- | --- |
| `@heroui/react`, `@heroui/styles` | Accessible application controls and shared styling | MIT |
| `@base-ui/react` | Headless dialogs, sheets, tabs, selects, menus, popovers, and tooltips | MIT |
| `class-variance-authority`, `tailwind-merge` | Desktop primitive variants and class merging | Apache-2.0, MIT |
| `@shadcn/react` | Legacy shared UI presentation outside the desktop and mobile chat | MIT |
| `react-virtuoso` | Desktop and mobile windowing for long Beautiful UI transcripts | MIT |
| `react-markdown` | React-safe CommonMark rendering | MIT |
| `remark-gfm` | Tables, task lists, strikethrough, and other GFM syntax | MIT |
| `rehype-sanitize` | GitHub-style allowlist sanitization after Markdown parsing | MIT |
| `lucide-react` | Interface icons | ISC |

The package licenses above are also present in each installed package. Release
packaging must retain the license notices required by the resolved
dependencies.

## Rendering security boundary

Assistant treats message Markdown, tool summaries, source metadata, and error
messages as untrusted presentation data.

- Raw HTML is skipped and the parsed tree passes through `rehype-sanitize`.
- Markdown and canonical source links open only `http:` or `https:` URLs.
- Links opened in another browsing context use `noopener` and `noreferrer`.
- Markdown images are rendered as inert alt-text placeholders, so a response
  cannot trigger a tracking request.
- Code is text-rendered in scrollable `<pre><code>` elements; it is never
  evaluated.
- Tool summaries and identifiers render as text. They do not invoke Fabric.
- Retry is a callback to the owning app. The renderer does not schedule,
  persist, or resend commands.

Focused coverage lives in
`packages/ui/tests/message-part-renderer.test.tsx`,
`apps/desktop/tests/conversation-parts.test.tsx`, and
`apps/mobile/tests/conversation-parts.test.tsx`.
