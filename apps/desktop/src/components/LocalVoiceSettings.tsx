import { useEffect, useRef, useState } from "react";
import type { NativeTtsModelId } from "@assistant/core/browser";
import { Button, Field, SelectControl, SettingsFooter, SettingsRow, SettingsSection, Textarea } from "../design/index.js";
import { chooseVoiceReference, installLocalVoice, readVoiceSetup, subscribeVoiceSetup,
  BUILTIN_VOICE, type VoiceReferenceChoice, type VoiceSetup } from "../nativeTts.js";

/** The voice a fresh install starts with: Pocket's built-in voice, or nothing for OmniVoice (it needs a clip). */
function startingReference(model: NativeTtsModelId): VoiceReferenceChoice | undefined {
  return model === "pocket" ? { selectionId: BUILTIN_VOICE.selectionId, name: BUILTIN_VOICE.name } : undefined;
}

/** Native acquisition only; playback and Hermes provider configuration stay independent. */
export function LocalVoiceSettings({ installationAllowed, model = "pocket", onVoiceSelected }: { installationAllowed: boolean; model?: NativeTtsModelId; onVoiceSelected?: (model: NativeTtsModelId) => void }) {
  const [setup, setSetup] = useState<VoiceSetup>();
  const [reference, setReference] = useState<VoiceReferenceChoice | undefined>(() => startingReference(model));
  const [transcript, setTranscript] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const alive = useRef(false);
  const pending = useRef(false);
  const draftChanged = useRef(false);
  const builtin = reference?.selectionId === BUILTIN_VOICE.selectionId;
  useEffect(() => {
    alive.current = true;
    let disposed = false;
    let release: (() => void) | undefined;
    let revision = 0;
    draftChanged.current = false;
    setReference(startingReference(model));
    setTranscript("");
    void subscribeVoiceSetup(value => { if ((value.model ?? "pocket") !== model) return; revision++; if (!disposed) setSetup(value); }).then(async stop => {
      if (disposed) { stop(); return; }
      release = stop;
      const current = revision;
      const value = await readVoiceSetup(model);
      if (!disposed && current === revision) {
        setSetup(value);
        if (!draftChanged.current && value.defaultVoice === false && value.voiceName) {
          // An installed clip: show it, with its words, until the person picks another.
          setReference({ selectionId: "installed", name: value.voiceName });
          setTranscript(value.referenceText ?? "");
        }
      }
    }).catch(() => { if (!disposed) setError("Voice setup status is unavailable. Reopen Settings to retry."); });
    return () => { disposed = true; alive.current = false; release?.(); };
  }, [model]);
  async function choose() {
    if (pending.current || !installationAllowed) return;
    pending.current = true; setBusy(true); setError("");
    try {
      const selected = await chooseVoiceReference();
      if (alive.current && selected) { draftChanged.current = true; setReference(selected); setTranscript(""); }
    } catch (error) { if (alive.current) setError(String(error)); }
    finally { pending.current = false; if (alive.current) setBusy(false); }
  }
  const ready = Boolean(reference) && reference?.selectionId !== "installed" && (builtin || transcript.trim().length > 0);
  async function install() {
    if (pending.current || !installationAllowed || !reference || !ready) return;
    pending.current = true; setBusy(true); setError("");
    try {
      const result = await installLocalVoice(reference.selectionId, builtin ? "" : transcript, model);
      if (alive.current) { setSetup(result); onVoiceSelected?.(model); }
    } catch (error) { if (alive.current) setError(String(error)); }
    finally { pending.current = false; if (alive.current) setBusy(false); }
  }
  async function useBuiltin() {
    if (pending.current || !installationAllowed || model !== "pocket") return;
    pending.current = true; setBusy(true); setError("");
    try {
      if (setup?.installed) {
        const result = await installLocalVoice(BUILTIN_VOICE.selectionId, "", model);
        if (alive.current) setSetup(result);
      }
      if (alive.current) {
        draftChanged.current = true;
        setReference(startingReference(model));
        setTranscript("");
        onVoiceSelected?.(model);
      }
    } catch (error) { if (alive.current) setError(String(error)); }
    finally { pending.current = false; if (alive.current) setBusy(false); }
  }
  return <SettingsSection title="Avatar’s voice">
    <SettingsRow title="Speech engine"
      control={<SelectControl label="Speech engine" value={model} disabled={busy} options={[
        { id: "pocket", label: "Pocket TTS", description: "Works on any computer" },
        { id: "omnivoice", label: "OmniVoice", description: "Copies a voice clip · needs a GPU" },
      ]} onChange={value => { if (value === "omnivoice" || value === "pocket") { setSetup(undefined); setError(""); onVoiceSelected?.(value); } }} />} />
    <SettingsRow title="Voice"
      description={reference?.name ?? "Choose a speech clip, 1 to 120 seconds long"}
      status={model === "pocket" && !builtin ? "Copying a voice with Pocket TTS needs Hugging Face access on this computer." : undefined}
      control={<Button variant="outline" disabled={busy || !installationAllowed} onClick={() => void choose()}>Choose a clip</Button>} />
    {builtin ? null : <Field label="What the clip says">
      <Textarea value={transcript} rows={4} maxLength={10_000} readOnly={reference?.selectionId === "installed"} disabled={busy || !installationAllowed}
        onChange={event => { draftChanged.current = true; setTranscript(event.target.value); }} />
    </Field>}
    <SettingsFooter status={<>
      {setup && setup.state !== "error" ? <span role="status" className="block text-foreground">{setup.message}</span> : null}
      {!installationAllowed ? <span className="block">Voice installation is turned off for this session.</span> : null}
      {error || setup?.state === "error" ? <span role="alert" className="block text-destructive-foreground">{error || setup?.message}</span> : null}
    </>}>
      {model === "pocket" && !builtin ? <Button variant="outline" disabled={busy || !installationAllowed} onClick={() => void useBuiltin()}>Use built-in voice</Button> : null}
      <Button variant={setup?.installed ? "outline" : "default"} disabled={busy || !installationAllowed || !ready}
        onClick={() => void install()}>{busy ? "Preparing voice…" : setup?.installed ? "Update voice" : "Install voice"}</Button>
    </SettingsFooter>
  </SettingsSection>;
}
