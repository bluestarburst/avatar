import { agreePartial, type PartialTranscript, type ProfileTemplate } from "@assistant/core/conversation";
import { LivePromptBar } from "@assistant/beautiful-ui/primitives/LivePromptBar";
import { useVoiceErrorNotice } from "@assistant/beautiful-ui/primitives/VoiceErrorNotice";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { LocalSpeechEngine } from "../localSpeechEngine.js";
import { Button, Notice } from "../design/index.js";

/*
 * Desktop wiring for the shared composer: draft, Enter to send, local dictation and the Hermes voice call. Model and
 * host are chosen in Settings, not here.
 */
export function PromptComposer({
  replication,
  agentId,
  opening = false,
  busy,
  canCancel = busy,
  ready,
  closed = false,
  draft,
  onDraftChange,
  onSend,
  onCancel,
  onVoiceStart,
  nativeVoice,
  wakeEvent,
  providerError,
  onFixProvider,
}: {
  replication?: ProfileSource;
  /** The visible conversation; its agent names the placeholder. */
  agentId?: string;
  minimal?: boolean;
  opening?: boolean;
  busy: boolean;
  canCancel?: boolean;
  ready: boolean;
  /** This thread takes no prompts at all (archived, a task thread, or none open), so there is nothing to draft. */
  closed?: boolean;
  /** When given, its owner also clears it once it accepts that text. */
  draft?: string;
  onDraftChange?(text: string): void;
  /** Rejects when the text was not accepted; it then stays in the box. */
  onSend(text: string): void | Promise<void>;
  onCancel(): void;
  onVoiceStart(): void;
  nativeVoice?: { active: boolean; pending: boolean; error?: string; toggle(): Promise<void> };
  wakeEvent?: { message?: string };
  providerError?: string;
  onFixProvider?(): void;
}) {
  const [localText, setLocalText] = useState("");
  const text = draft ?? localText;
  const setText = (next: string | ((current: string) => string)) => {
    const value = typeof next === "function" ? next(text) : next;
    if (onDraftChange) onDraftChange(value);
    else setLocalText(value);
  };
  const [voicePhase, setVoicePhase] = useState<"idle" | "preparing" | "recording" | "transcribing">("idle");
  const [partial, setPartial] = useState<PartialTranscript>();
  const partialRef = useRef<PartialTranscript | undefined>(undefined);
  const voiceError = useVoiceErrorNotice(nativeVoice?.error, wakeEvent);
  const speechRef = useRef<LocalSpeechEngine | null>(null);
  if (!speechRef.current) speechRef.current = new LocalSpeechEngine();
  function showPartial(text?: string): void {
    if (!text?.trim()) {
      partialRef.current = undefined;
      setPartial(undefined);
      return;
    }
    partialRef.current = agreePartial(partialRef.current?.text, text);
    setPartial(partialRef.current);
  }
  useEffect(() => {
    const engine = speechRef.current;
    if (!engine) return;
    engine.onPartial = (text) => showPartial(text);
    return () => { engine.onPartial = undefined; };
  }, []);
  const agentName = useAgentName(replication, agentId);
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== "visible") {
        void speechRef.current?.cancel();
        partialRef.current = undefined;
        setPartial(undefined);
        setVoicePhase("idle");
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      void speechRef.current?.cancel();
    };
  }, []);
  // A readiness re-check holds Send, not the keyboard: disabling a box that was usable drops every key typed meanwhile.
  const usable = useRef(new Set<string>());
  if (ready) usable.current.add(agentId ?? "");
  const typable = ready || (!closed && usable.current.has(agentId ?? ""));
  const sending = useRef(new Set<string>());
  // The text leaves the box only once it is accepted, so a refused or interrupted send is never lost.
  async function submit(event: FormEvent) {
    event.preventDefault();
    const value = text.trim();
    if (!value || !ready || sending.current.has(value)) return;
    sending.current.add(value);
    try {
      await onSend(value);
      if (!onDraftChange) setLocalText((current) => current.trim() === value ? "" : current);
    } catch {
      // The sender says why; the text is still here to send again.
    } finally {
      sending.current.delete(value);
    }
  }
  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.currentTarget.form?.requestSubmit();
    }
  }
  async function toggleDictation(): Promise<void> {
    voiceError.clear();
    const engine = speechRef.current!;
    try {
      if (engine.recording) {
        setVoicePhase("transcribing");
        const transcript = await engine.stopAndTranscribe();
        setText((current) => current ? `${current.trimEnd()} ${transcript}` : transcript);
        showPartial();
        setVoicePhase("idle");
        return;
      }
      if (busy) onCancel();
      onVoiceStart();
      showPartial();
      setVoicePhase("preparing");
      await engine.prepare();
      await engine.start();
      setVoicePhase("recording");
    } catch (error) {
      voiceError.report(error instanceof Error ? error.message : String(error));
      await engine.cancel().catch(() => undefined);
      showPartial();
      setVoicePhase("idle");
    }
  }
  const recording = voicePhase === "recording";
  return (
    <LivePromptBar
      value={text}
      onChange={setText}
      onKeyDown={keyDown}
      onSubmit={(event) => void submit(event)}
      placeholder={opening ? "Opening Avatar…" : ready ? `Message ${agentName}` : "Starting Avatar… Saved messages are read-only"}
      disabled={!typable}
      partial={partial}
      canSend={ready}
      notice={providerError && onFixProvider ? <>
        <Notice variant="error" title={providerError}
          action={<Button size="sm" variant="outline" onClick={onFixProvider}>Fix</Button>} />
        {voiceError.notice}
      </> : voiceError.notice}
      onStop={canCancel ? onCancel : undefined}
      mic={{
        label: recording ? "Stop recording and transcribe" : "Record voice locally",
        active: recording,
        disabled: !ready || voicePhase === "preparing" || voicePhase === "transcribing" || Boolean(nativeVoice?.active),
        onPress: () => void toggleDictation(),
      }}
      call={nativeVoice ? {
        label: nativeVoice.active ? "Hang up call" : "Start call",
        active: nativeVoice.active,
        disabled: !nativeVoice.active && (nativeVoice.pending || !ready || voicePhase !== "idle"),
        onPress: () => {
          voiceError.clear();
          void nativeVoice.toggle();
        },
      } : undefined}
    />
  );
}

type ProfileSource = {
  store: { profileTemplates(): Promise<ReadonlyArray<{ kind: string; template?: ProfileTemplate }>> };
  subscribe(listener: () => void): () => void;
};

/** The saved display name of the agent behind a conversation (`agent` or `agent:task:id`). */
function useAgentName(replication: ProfileSource | undefined, conversationId: string | undefined): string {
  const [templates, setTemplates] = useState<ReadonlyArray<ProfileTemplate>>([]);
  useEffect(() => {
    if (!replication) return;
    let live = true;
    const read = () => void replication.store.profileTemplates().then((rows) => {
      if (live) setTemplates(rows.flatMap((row) => row.kind === "profile_template_put" && row.template ? [row.template] : []));
    }).catch(() => {});
    read();
    const unsubscribe = replication.subscribe(read);
    return () => { live = false; unsubscribe(); };
  }, [replication]);
  const agentId = conversationId?.split(":task:")[0];
  return templates.find((template) => template.templateId === agentId)?.displayName || "Avatar";
}
