import { ArrowUp, AudioLines, Mic, PhoneOff, Square } from "lucide-react";
import { useLayoutEffect, useRef, type FormEvent, type KeyboardEvent, type ReactNode, type Ref } from "react";

export type PromptBarPartial = {
  /** Words that have agreed across readings. */
  stable: string;
  /** The tail still being revised. */
  tentative: string;
};

export type PromptBarVoiceControl = {
  /** Accessible name; it says what a press does now. */
  label: string;
  /** True while recording (mic) or while the call is up (call). */
  active: boolean;
  disabled: boolean;
  onPress(): void;
};

/**
 * The real chat composer, shared by desktop and mobile. Idle it is one pill: prompt, mic and the accent button
 * (voice call while the draft is empty, send once it has text). When the draft needs a second line it becomes a card with
 * the text on top and the controls on a bottom row. Both shapes are the same elements, so the textarea is never
 * remounted and focus and IME composition survive the change.
 */
export function LivePromptBar({ value, disabled, placeholder, notice, partial, inputRef, formAriaLabel, canSend, mic, call, onStop, onChange, onKeyDown, onSubmit }: {
  value: string;
  disabled: boolean;
  placeholder: string;
  notice?: ReactNode;
  /** Live dictation text, shown above the field until the final transcript lands. */
  partial?: PromptBarPartial;
  inputRef?: Ref<HTMLTextAreaElement>;
  formAriaLabel?: string;
  /** Whether the host accepts a prompt now; an empty draft is never sendable. */
  canSend: boolean;
  mic?: PromptBarVoiceControl;
  call?: PromptBarVoiceControl;
  /** Present only while a response can be stopped. */
  onStop?(): void;
  onChange(value: string): void;
  onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void;
  onSubmit(event: FormEvent<HTMLFormElement>): void;
}) {
  const fieldRef = useRef<HTMLDivElement>(null);
  const hasText = value.trim().length > 0;

  useLayoutEffect(() => {
    if (fieldRef.current) fitPrompt(fieldRef.current);
  }, [value]);

  // Wrapping also changes when the composer or its controls change width.
  useLayoutEffect(() => {
    const field = fieldRef.current;
    const actions = field?.querySelector<HTMLElement>(".composer-actions");
    if (!field || !actions) return;
    let widths = "";
    const observer = new ResizeObserver(() => {
      const next = `${field.clientWidth}:${actions.clientWidth}`;
      if (next === widths) return;
      widths = next;
      fitPrompt(field);
    });
    observer.observe(field);
    observer.observe(actions);
    return () => observer.disconnect();
  }, []);

  return <form className="assistant-composer" aria-label={formAriaLabel} onSubmit={onSubmit}>
    {notice ? <div className="composer-notice">{notice}</div> : null}
    {partial && (partial.stable || partial.tentative) ? <div className="composer-partial" aria-live="polite" aria-atomic="true">
      {partial.stable ? <span>{partial.stable}</span> : null}
      {partial.stable && partial.tentative ? " " : null}
      {partial.tentative ? <span className="composer-partial__tentative">{partial.tentative}</span> : null}
    </div> : null}
    <div ref={fieldRef} className="composer-field">
      <textarea
        ref={inputRef}
        className="composer-input"
        name="prompt"
        aria-label="Message to Avatar"
        rows={1}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        disabled={disabled}
      />
      <div className="composer-actions">
        {onStop ? <button key="stop" type="button" className="composer-button composer-stop" aria-label="Stop response" title="Stop response" onClick={onStop}>
          <Square className="composer-stop-icon" aria-hidden="true" />
        </button> : null}
        {mic ? <button key="mic" type="button" className="composer-button" aria-label={mic.label} title={mic.label}
          aria-pressed={mic.active} disabled={mic.disabled} onClick={mic.onPress}>
          {mic.active ? <Square className="composer-stop-icon" aria-hidden="true" /> : <Mic aria-hidden="true" />}
        </button> : null}
        {call && (call.active || !hasText) ? <button key="call" type="button"
          className={`composer-button ${call.active ? "composer-hang-up" : "composer-accent"}`}
          aria-label={call.label} title={call.label} aria-pressed={call.active} disabled={call.disabled} onClick={call.onPress}>
          {call.active ? <PhoneOff aria-hidden="true" /> : <AudioLines aria-hidden="true" />}
        </button> : null}
        {!call || hasText ? <button key="send" type="submit" className="composer-button composer-accent" aria-label="Send message"
          title="Send message" disabled={!canSend || !hasText}><ArrowUp aria-hidden="true" /></button> : null}
      </div>
    </div>
  </form>;
}

/** Choose pill or card, size the textarea to its text, and ease the field between the two heights. */
function fitPrompt(field: HTMLElement) {
  const textarea = field.querySelector("textarea");
  if (!textarea) return;
  const before = field.getBoundingClientRect().height;
  const scrollTop = textarea.scrollTop;
  field.getAnimations?.().forEach((animation) => animation.cancel());

  // Wrapping is always judged at the pill's width; judging it at the card's width would flip back and forth.
  field.dataset.expanded = "false";
  textarea.style.height = "0px";
  const style = getComputedStyle(textarea);
  const oneLine = parseFloat(style.lineHeight) + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
  const expanded = textarea.value.includes("\n") || (textarea.value !== "" && textarea.scrollHeight > oneLine + 1);
  field.dataset.expanded = String(expanded);
  textarea.style.height = "0px";
  const height = textarea.scrollHeight;
  textarea.style.height = `${height}px`;
  // CSS owns the maximum (including the keyboard viewport); only past it does the text scroll.
  textarea.style.overflowY = height > textarea.clientHeight + 1 ? "auto" : "hidden";
  textarea.scrollTop = scrollTop;

  const after = field.getBoundingClientRect().height;
  if (before && after !== before && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
    // An app may set --composer-transition-ms; mobile uses T3 Code's 220 ms ease.
    const custom = parseFloat(getComputedStyle(field).getPropertyValue("--composer-transition-ms"));
    field.animate?.([{ height: `${before}px` }, { height: `${after}px` }], custom
      ? { duration: custom, easing: "ease-in-out" }
      : { duration: 120, easing: "ease-out" });
  }
}
