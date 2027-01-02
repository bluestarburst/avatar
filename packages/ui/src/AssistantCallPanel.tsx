import { useEffect, useRef, type CSSProperties } from "react";
import { Mic, MicOff, Phone, Volume2, VolumeX, X } from "lucide-react";
import type { PartialTranscript } from "@assistant/core/conversation";
import { useCallPanelDrag } from "./useCallPanelDrag.js";

export interface AssistantCallState {
  active: boolean;
  pending: boolean;
  status: string;
  error?: string;
  startedAt?: number;
  muted?: boolean;
  speaker?: boolean;
  /** Live caller speech while a turn is still being spoken. */
  partial?: PartialTranscript;
}

/** Reports how loud each side is, 0 to 1, until the returned stop is called. A side keeps its level until the next report. */
export type CallLevelSource = (listener: (level: number, side: CallSide) => void) => () => void;
/** `input` is the caller's microphone, `output` is Avatar's voice. */
export type CallSide = "input" | "output";

const BARS = 18;
const STEP_MS = 80;
const TAPERED = BARS / 6;
/** Only the outer sixth at each end rounds off, in a quarter sine. Every other bar keeps its full height. */
const taper = (index: number) => Math.sin(Math.PI / 2 * Math.min(1, (Math.min(index, BARS - 1 - index) + 1) / (TAPERED + 1))).toFixed(2);

/** The last second and a half of the call, newest on the right. Avatar's voice is drawn behind the caller's. */
function CallWaveform({ level, muted }: { level?: CallLevelSource; muted: boolean }) {
  const root = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const wave = root.current;
    if (!level || !wave) return;
    const now = { input: 0, output: 0 }, peak = { input: 0, output: 0 };
    const stop = level((value, side) => { now[side] = value; peak[side] = Math.max(peak[side], value); });
    const bars = [...wave.children] as HTMLElement[];
    const past = bars.map(() => ({ input: 0, output: 0 }));
    // Written to the elements, so a moving waveform renders nothing.
    const timer = setInterval(() => {
      past.shift();
      past.push({ input: muted ? 0 : peak.input, output: peak.output });
      Object.assign(peak, now);
      past.forEach((sample, index) => {
        bars[index]!.style.setProperty("--call-input", sample.input.toFixed(2));
        bars[index]!.style.setProperty("--call-output", sample.output.toFixed(2));
      });
    }, STEP_MS);
    return () => { stop(); clearInterval(timer); };
  }, [level, muted]);
  return <span ref={root} className="assistant-call__wave" aria-hidden="true">{Array.from({ length: BARS }, (_, index) => <i key={index} style={{ "--taper": taper(index) } as CSSProperties} />)}</span>;
}

/** Call presentation only. Capture and speech belong to the supplied voice owner. */
export function AssistantCallPanel({ state, onHangUp, onMute, onSpeaker, audioLabel = "Audio", touchFriendly = false, draggable = false, level }: {
  state: AssistantCallState;
  level?: CallLevelSource;
  onHangUp(): void;
  onMute(): void;
  onSpeaker(): void;
  /** "Speaker" switches between earpiece and speaker; "Audio" turns the reply's sound off. */
  audioLabel?: "Audio" | "Speaker";
  touchFriendly?: boolean;
  draggable?: boolean;
}) {
  const { panelRef, dragHandleProps } = useCallPanelDrag(draggable, state.active || Boolean(state.error));
  if (!state.active && !state.error) return null;
  const silent = state.speaker === false;
  const route = audioLabel === "Speaker";
  return <section ref={panelRef} className="assistant-call" aria-label="Voice call" data-touch={touchFriendly || undefined}
    data-pending={state.pending || undefined} data-movable={draggable || undefined}>
    <div className="assistant-call__signal" title={state.status} {...dragHandleProps}>
      {state.error ? <p role="alert">{state.error}</p> : <>
        <CallWaveform level={level} muted={Boolean(state.muted)} />
        {state.partial?.text ? <p className="assistant-call__partial" aria-live="polite" aria-atomic="true">
          {state.partial.stable ? <span>{state.partial.stable}</span> : null}
          {state.partial.stable && state.partial.tentative ? " " : null}
          {state.partial.tentative ? <span className="assistant-call__tentative">{state.partial.tentative}</span> : null}
        </p> : null}
        <span role="status" className="sr-only">{state.muted ? "Muted" : state.status}</span>
      </>}
    </div>
    {state.active ? <>
      <button type="button" aria-label={state.muted ? "Unmute microphone" : "Mute microphone"} aria-pressed={Boolean(state.muted)} data-on={state.muted || undefined}
        disabled={state.pending} onClick={onMute}>{state.muted ? <MicOff aria-hidden="true" /> : <Mic aria-hidden="true" />}</button>
      <button type="button" aria-label={route ? silent ? "Use speaker" : "Use earpiece" : silent ? "Enable call audio" : "Disable call audio"} aria-pressed={!silent}
        data-on={route !== silent || undefined} disabled={state.pending} onClick={onSpeaker}>{silent && !route ? <VolumeX aria-hidden="true" /> : <Volume2 aria-hidden="true" />}</button>
      <button type="button" className="assistant-call__end" aria-label="Hang up call" onClick={onHangUp}><Phone aria-hidden="true" /></button>
    </> : <button type="button" aria-label="Dismiss" onClick={onHangUp}><X aria-hidden="true" /></button>}
  </section>;
}
