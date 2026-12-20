import { useEffect, useRef, useState } from "react";
import { GripVertical, LoaderCircle, Mic, MicOff, PhoneOff, Volume2, VolumeX } from "lucide-react";
import { useCallPanelDrag } from "./useCallPanelDrag.js";

export interface AssistantCallState {
  active: boolean;
  pending: boolean;
  status: string;
  error?: string;
  startedAt?: number;
  muted?: boolean;
  speaker?: boolean;
}

/** Reports the microphone level, 0 to 1, until the returned stop is called. */
export type CallLevelSource = (listener: (level: number) => void) => () => void;

/** Call presentation only. Capture and speech belong to the supplied voice owner. */
export function AssistantCallPanel({ state, onHangUp, onMute, onSpeaker, audioLabel = "Audio", compact = false, draggable = false, detail, level }: {
  state: AssistantCallState;
  /** Moves the bars with the microphone while listening. */
  level?: CallLevelSource;
  onHangUp(): void;
  onMute(): void;
  onSpeaker(): void;
  audioLabel?: string;
  compact?: boolean;
  draggable?: boolean;
  detail?: string;
}) {
  const [now, setNow] = useState(Date.now);
  const { panelRef, dragHandleProps } = useCallPanelDrag(draggable, state.active || Boolean(state.error));
  useEffect(() => {
    if (!state.active || !state.startedAt) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [state.active, state.startedAt]);
  const raw = state.status.toLowerCase();
  const phase = state.error ? "error" : state.muted ? "muted"
    : raw.includes("stopping") ? "ending" : state.pending ? "connecting"
    : raw.includes("transcrib") ? "processing" : raw.includes("respond") ? "thinking"
    : raw.includes("speak") ? "speaking" : raw.includes("lost") ? "offline" : "listening";
  const bars = useRef<HTMLSpanElement>(null);
  const metering = state.active && phase === "listening";
  useEffect(() => {
    const meter = bars.current;
    if (!level || !metering || !meter) return;
    // Written to the element, so ten samples a second render nothing.
    const stop = level(value => {
      meter.dataset.metered = "";
      meter.style.setProperty("--assistant-call-level", String(value));
    });
    return () => {
      stop();
      delete meter.dataset.metered;
      meter.style.removeProperty("--assistant-call-level");
    };
  }, [level, metering]);
  if (!state.active && !state.error) return null;
  const label = { error: "Call issue", muted: "Muted", ending: "Ending", connecting: "Preparing",
    processing: "Processing", thinking: "Thinking", speaking: "Speaking", offline: "Offline", listening: "Listening" }[phase];
  const seconds = state.startedAt ? Math.max(0, Math.floor((now - state.startedAt) / 1000)) : 0;
  const duration = `${Math.floor(seconds / 60).toString().padStart(2, "0")}:${(seconds % 60).toString().padStart(2, "0")}`;
  return <section ref={panelRef} className={`assistant-call${compact ? " assistant-call--compact" : ""}`} aria-label="Voice call" data-phase={phase} data-movable={draggable || undefined}>
    <div className="assistant-call__identity" {...dragHandleProps}>
      <div className="assistant-call__portrait" aria-hidden="true">{phase === "muted" ? <MicOff /> : phase === "connecting" || phase === "ending" ? <LoaderCircle className="assistant-call__loading" />
        : <span ref={bars} className="assistant-call__bars"><i /><i /><i /><i /><i /></span>}</div>
      <div className="assistant-call__name"><h2>Avatar</h2><p role="status" aria-live="polite" title={state.status}>{label}</p></div>
      <time className="assistant-call__duration" style={{visibility:state.startedAt && state.active ? "visible" : "hidden"}} aria-hidden={!state.startedAt || !state.active}
        aria-label={`Call duration ${duration}`}>{duration}</time>
      {draggable ? <GripVertical className="assistant-call__grip" aria-hidden="true" /> : null}
    </div>
    {state.error ? <p className="assistant-call__error" role="alert">{state.error}</p> : null}
    {state.active ? <div className="assistant-call__controls">
      <div><button type="button" aria-label={state.muted ? "Unmute microphone" : "Mute microphone"} aria-pressed={Boolean(state.muted)}
        disabled={state.pending} onClick={onMute}>{state.muted ? <MicOff aria-hidden="true" /> : <Mic aria-hidden="true" />}</button><span>{state.muted ? "Unmute" : "Mute"}</span></div>
      <div><button type="button" aria-label={audioLabel === "Speaker" ? state.speaker === false ? "Use speaker" : "Use earpiece" : state.speaker === false ? "Enable call audio" : "Disable call audio"} aria-pressed={state.speaker !== false}
        disabled={state.pending} onClick={onSpeaker}>{state.speaker === false ? <VolumeX aria-hidden="true" /> : <Volume2 aria-hidden="true" />}</button><span>{audioLabel}</span></div>
      <div><button type="button" className="assistant-call__end" aria-label="Hang up call" onClick={onHangUp}><PhoneOff aria-hidden="true" /></button><span>End</span></div>
    </div> : null}
    {!state.active && state.error ? <button type="button" className="assistant-call__dismiss" onClick={onHangUp}>Dismiss</button> : null}
    {detail ? <p className="assistant-call__detail">{detail}</p> : null}
  </section>;
}
