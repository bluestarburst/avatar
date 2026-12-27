import { useEffect, useState, type FormEvent } from "react";
import { Settings2 } from "lucide-react";
import IceCreamHarness from "@assistant/beautiful-ui/site/IceCreamHarness";
import { LivePromptBar } from "@assistant/beautiful-ui/primitives/LivePromptBar";
import { Button, ConversationHeader } from "@assistant/ui";
import { WARM_HISTORY_MAX_TURNS } from "./warmHistory.js";
import { MobileApprovalCenter, MobileConversation, MobileVoiceCall, type MobileConversationMessage } from "./MobileApp.js";

/**
 * Fixture chat stages for the browser preview (`mobile-preview.html?scenario=…`). They render the
 * real conversation, composer and approval components with canned messages, so the chat can be
 * checked at phone width with no account, host or network.
 */
export type ChatPreviewScenario = "streaming" | "long" | "keyboard" | "approval" | "reconnect" | "call";

export function ChatPreview({ scenario }: { scenario: ChatPreviewScenario }) {
  const [draft, setDraft] = useState(scenario === "keyboard"
    ? "Can you compare the two plans and tell me which one keeps the weekend free? I also want to know"
    : "");
  const [call, setCall] = useState<{ callId: string; title: string }>();
  const arrival = useArrival(scenario === "reconnect");
  const busy = scenario === "streaming" || arrival.busy;
  useEffect(() => {
    // Headless captures cannot tap: focus the draft for "keyboard", and with `&scrolled` read back up the history.
    const timer = setTimeout(() => {
      if (scenario === "keyboard") document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message to Avatar"]')?.focus();
      if (new URLSearchParams(location.search).has("scrolled")) {
        const region = document.querySelector<HTMLElement>('[aria-label="Messages"]');
        const scroller = region?.querySelector<HTMLElement>("[data-virtuoso-scroller]") ?? region;
        scroller?.scrollBy({ top: -900 });
      }
    }, 500);
    return () => clearTimeout(timer);
  }, [scenario]);
  const messages = scenario === "reconnect" ? arrival.messages : scenario === "long" ? longHistory() : scenario === "streaming" ? streamingTurn() : scenario === "call" ? voiceCall() : shortHistory();
  return (
    <div className="assistant-focused mobile-app-viewport flex min-h-0 flex-col bg-page text-ink"
      data-keyboard-open={scenario === "keyboard" ? "true" : undefined}>
      <ConversationHeader className="mobile-beautiful-header" title="Avatar" syncState="current"
        actions={<Button variant="ghost" size="icon" aria-label="Avatar preferences"><Settings2 className="size-5" aria-hidden="true" /></Button>} />
      <div className="mobile-main-stage mobile-main-stage-chat flex min-h-0 flex-1 flex-col">
        <IceCreamHarness
          approval={scenario === "approval" ? <MobileApprovalCenter approvals={[{
            permissionRequestId: "preview-approval",
            title: "Run a command on Studio Desktop",
            description: "Avatar wants to list the files in your Downloads folder.",
            command: "ls ~/Downloads",
            allowSession: true,
            allowAlways: true,
          }]} onDecision={async () => undefined} /> : null}
          composer={<LivePromptBar
            value={draft}
            formAriaLabel="Message composer"
            disabled={false}
            placeholder="Message Avatar"
            canSend
            onChange={setDraft}
            onKeyDown={() => undefined}
            onSubmit={(event: FormEvent<HTMLFormElement>) => { event.preventDefault(); setDraft(""); }}
            onStop={busy ? () => undefined : undefined}
            mic={{ label: "Start local speech recording", active: false, disabled: false, onPress: () => undefined }}
            call={{ label: "Start call", active: false, disabled: false, onPress: () => undefined }}
          />}>
          <MobileConversation
            messages={messages}
            progress={arrival.progress}
            showThinking
            busy={busy}
            hasActiveConversation
            onSpeak={() => undefined}
            onStopSpeaking={() => undefined}
            onDeleteMessages={() => undefined}
            onOpenVoiceCall={(callId, title) => setCall({ callId, title })}
          />
          {call ? <MobileVoiceCall title={call.title} onBack={() => setCall(undefined)}>
            <MobileConversation messages={messages} callId={call.callId} busy={false} hasActiveConversation
              onSpeak={() => undefined} onStopSpeaking={() => undefined} onDeleteMessages={() => undefined} />
          </MobileVoiceCall> : null}
        </IceCreamHarness>
      </div>
    </div>
  );
}

/**
 * A launch with stored history: reconnect, sync, two missed messages, then a prompt and its reply.
 * `&long` has a history long enough for the virtual list, of which only the stored turns show at
 * first, as on a real launch. `&speed=0.5` plays at half speed.
 */
const ARRIVAL: readonly { at: number; progress?: string; stored?: boolean; add?: MobileConversationMessage[]; busy?: boolean }[] = [
  { at: 0, progress: "Reconnecting…", stored: true },
  { at: 500, progress: "Reconnecting…" },
  { at: 1_300, progress: "Reconnecting to Studio Desktop…" },
  { at: 2_600, progress: "Syncing messages…" },
  { at: 3_600, add: [
    { id: "missed-user", role: "user", text: "Did the backup finish?", status: "final" },
    { id: "missed-reply", role: "assistant", text: "It did, at 2:14 PM. Everything copied without errors.", status: "final" }] },
  { at: 5_200, busy: true, add: [{ id: "sent", role: "user", text: "Great. What should I do next?", status: "final" }] },
  { at: 6_800, add: [{ id: "reply", role: "assistant", text: "Take the evening off. The next backup runs on Sunday, and I'll tell you if anything needs you.", status: "final" }] },
];

function useArrival(active: boolean) {
  const [step, setStep] = useState(0);
  const query = new URLSearchParams(location.search);
  const speed = Number(query.get("speed")) || 1;
  useEffect(() => {
    if (!active) return;
    const timers = ARRIVAL.map(({ at }, index) => setTimeout(() => setStep(index), at / speed));
    return () => timers.forEach(clearTimeout);
  }, [active, speed]);
  const [history] = useState(() => query.has("long") ? longHistory() : shortHistory());
  const past = active ? ARRIVAL.slice(0, step + 1) : [];
  return {
    progress: past.at(-1)?.progress,
    busy: past.at(-1)?.busy ?? false,
    messages: [...(past.at(-1)?.stored ? history.slice(-WARM_HISTORY_MAX_TURNS) : history), ...past.flatMap(({ add }) => add ?? [])],
  };
}

const REPLIES = [
  "Sure. The first plan moves the dentist to Thursday, so Saturday stays open.",
  "Here is the short version:\n\n- **Plan A** keeps the weekend free.\n- **Plan B** finishes a day earlier but uses Saturday morning.",
  "I checked your calendar again. Nothing else overlaps with Friday evening.",
  "Done. I added a reminder for 8 AM on Thursday.",
];
const PROMPTS = [
  "Which plan keeps my weekend free?",
  "Summarise both plans for me.",
  "Does anything clash with Friday evening?",
  "Remind me about the dentist.",
];

function turn(index: number): MobileConversationMessage[] {
  return [
    { id: `user-${index}`, role: "user", text: PROMPTS[index % PROMPTS.length]!, status: "final" },
    { id: `assistant-${index}`, role: "assistant", text: REPLIES[index % REPLIES.length]!, status: "final" },
  ];
}

function shortHistory(): MobileConversationMessage[] {
  return [...turn(0), ...turn(1)];
}

function voiceCall(): MobileConversationMessage[] {
  return [...turn(0),
    { id: "call:preview:user", role: "user", text: "What's left for today?", status: "final" },
    { id: "call:preview:run:reply", role: "assistant", text: "Only the dentist at four. You can leave at half past three.", status: "final" },
    { id: "call-end:preview", role: "system", text: "Voice call lasted 1m 12s", status: "final" },
    ...turn(1)];
}

function longHistory(): MobileConversationMessage[] {
  const messages = Array.from({ length: 130 }, (_, index) => turn(index)).flat();
  messages.splice(messages.length - 2, 0, {
    id: "user-long",
    role: "user",
    text: Array.from({ length: 14 }, (_, line) => `Line ${line + 1} of a long pasted note about the trip itinerary and who is driving.`).join("\n"),
    status: "final",
  });
  return messages;
}

function streamingTurn(): MobileConversationMessage[] {
  const id = "assistant-live";
  return [
    ...shortHistory(),
    { id: "user-live", role: "user", text: "Plan a quiet Sunday for me.", status: "final" },
    {
      id, role: "assistant", text: "", status: "streaming",
      parts: [
        { kind: "reasoning", partId: "r1", messageId: id, ordinal: 0, status: "streaming", collapsed: false,
          text: "They asked for a quiet day. Keep it short: a slow morning, one outing, an early night." },
        { kind: "text", partId: "t1", messageId: id, ordinal: 1, status: "streaming",
          text: "Here's a calm Sunday:\n\n1. **Slow breakfast** at home, no alarms.\n2. A walk along the river around 11" },
      ],
    },
  ];
}
